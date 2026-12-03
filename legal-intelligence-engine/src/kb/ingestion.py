from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from urllib.parse import urlparse
from typing import Any, Dict, Optional

from src.kb.store import LegalKnowledgeStore


ALLOWED_OFFICIAL_DOMAINS = (
    "ontario.ca",
    "laws-lois.justice.gc.ca",
    "decisions.scc-csc.ca",
    "scc-csc.ca",
    "ontariocourts.ca",
    "canlii.org",
    "tribunalsontario.ca",
    "ocswssw.org",
    "lso.ca",
    "ombudsman.on.ca",
    "ipc.on.ca",
    "oacas.org",
)


class LegalIngestionPipeline:
    """Manages quarantined intake of new/updated legal sources, duplicate detection,
    version preservation, and human-verified promotion into the authoritative KB."""

    def __init__(self, store: LegalKnowledgeStore) -> None:
        self.store = store

    @staticmethod
    def is_authoritative_url(url: str) -> bool:
        """True only for an https/http URL whose hostname is an allow-listed domain or a subdomain of one.
        A substring check would accept look-alikes such as example.com/ontario.ca or lso.ca.phish.net."""
        try:
            parsed = urlparse(url.strip())
        except ValueError:
            return False
        if parsed.scheme not in ("http", "https"):
            return False
        host = (parsed.hostname or "").lower().rstrip(".")
        if not host:
            return False
        return any(host == domain or host.endswith("." + domain) for domain in ALLOWED_OFFICIAL_DOMAINS)

    def submit_to_learning_queue(
        self,
        submitted_by: str,
        authority_title: str,
        section_number: str,
        proposed_text: str,
        source_url: str,
        effective_date: str,
    ) -> Dict[str, Any]:
        """Quarantines proposed legal updates in learning_queue.
        Never allows unverified user submissions or AI conclusions directly into authoritative KB."""
        now = datetime.now(timezone.utc).isoformat()
        with self.store._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO learning_queue
                (submitted_at, submitted_by, authority_title, section_number, proposed_text, source_url, effective_date, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_human_review')
                """,
                (now, submitted_by, authority_title, section_number, proposed_text, source_url, effective_date),
            )
            queue_id = cur.lastrowid
        return {
            "queue_id": queue_id,
            "status": "pending_human_review",
            "authoritative_domain": self.is_authoritative_url(source_url),
        }

    def promote_verified_section(
        self,
        queue_id: int,
        reviewer: str,
        section_id: str,
        authority_id: str,
        title: str,
        tier: str,
        hierarchy_level: int,
        corpus_version: str,
        supersedes_section_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Promotes a human-reviewed learning_queue item to the authoritative KB,
        preserving any prior version by setting superseded_date."""
        with self.store._connect() as conn:
            item = conn.execute(
                "SELECT * FROM learning_queue WHERE queue_id = ?", (queue_id,)
            ).fetchone()
            if not item:
                raise ValueError(f"Queue item {queue_id} not found.")
            if not self.is_authoritative_url(item["source_url"]):
                raise ValueError("Cannot promote item without an authoritative source URL.")

            content_hash = hashlib.sha256(item["proposed_text"].encode("utf-8")).hexdigest()
            dup = conn.execute(
                "SELECT section_id FROM sections WHERE content_hash = ?", (content_hash,)
            ).fetchone()
            if dup:
                conn.execute(
                    "UPDATE learning_queue SET status = 'rejected_duplicate', review_notes = ? WHERE queue_id = ?",
                    (f"Duplicate of {dup['section_id']} reviewed by {reviewer}", queue_id),
                )
                return {"status": "rejected_duplicate", "duplicate_of": dup["section_id"]}

            if supersedes_section_id:
                conn.execute(
                    "UPDATE sections SET superseded_date = ? WHERE section_id = ?",
                    (item["effective_date"], supersedes_section_id),
                )

            conn.execute(
                """
                INSERT OR REPLACE INTO sections
                (section_id, authority_id, section_number, title, tier, hierarchy_level,
                 effective_date, superseded_date, source_url, text, keywords_json,
                 cross_references_json, content_hash, corpus_version)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
                """,
                (
                    section_id,
                    authority_id,
                    item["section_number"],
                    title,
                    tier,
                    hierarchy_level,
                    item["effective_date"],
                    item["source_url"],
                    item["proposed_text"],
                    json.dumps([]),
                    json.dumps([]),
                    content_hash,
                    corpus_version,
                ),
            )
            conn.execute(
                "UPDATE learning_queue SET status = 'promoted', review_notes = ? WHERE queue_id = ?",
                (f"Verified and promoted by {reviewer}", queue_id),
            )
        return {"status": "promoted", "section_id": section_id}
