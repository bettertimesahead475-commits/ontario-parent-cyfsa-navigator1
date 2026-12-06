from __future__ import annotations

import hashlib
from contextlib import contextmanager
import json
import math
import re
import sqlite3
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple


class LegalKnowledgeStore:
    """Versioned SQLite-backed legal knowledge base with hybrid keyword + TF-IDF retrieval
    and historical date filtering."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        # sqlite3's own context manager only commits or rolls back; it does not close.
        # Close explicitly so each call releases its file handle.
        conn = sqlite3.connect(str(self.db_path))
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS authorities (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    short_name TEXT NOT NULL,
                    tier TEXT NOT NULL,
                    hierarchy_level INTEGER NOT NULL,
                    jurisdiction TEXT NOT NULL,
                    citation TEXT NOT NULL,
                    effective_date TEXT NOT NULL,
                    repeal_date TEXT,
                    source_url TEXT NOT NULL,
                    source_reliability TEXT NOT NULL,
                    verification_status TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sections (
                    section_id TEXT PRIMARY KEY,
                    authority_id TEXT NOT NULL,
                    section_number TEXT NOT NULL,
                    title TEXT NOT NULL,
                    tier TEXT NOT NULL,
                    hierarchy_level INTEGER NOT NULL,
                    effective_date TEXT NOT NULL,
                    superseded_date TEXT,
                    source_url TEXT NOT NULL,
                    text TEXT NOT NULL,
                    keywords_json TEXT NOT NULL,
                    cross_references_json TEXT NOT NULL,
                    content_hash TEXT NOT NULL,
                    corpus_version TEXT NOT NULL,
                    FOREIGN KEY (authority_id) REFERENCES authorities(id)
                );

                CREATE TABLE IF NOT EXISTS learning_queue (
                    queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    submitted_at TEXT NOT NULL,
                    submitted_by TEXT NOT NULL,
                    authority_title TEXT NOT NULL,
                    section_number TEXT NOT NULL,
                    proposed_text TEXT NOT NULL,
                    source_url TEXT NOT NULL,
                    effective_date TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending_human_review',
                    review_notes TEXT
                );
                """
            )

    def load_from_json(self, inventory_path: Path, corpus_path: Path) -> Dict[str, int]:
        inventory = json.loads(inventory_path.read_text(encoding="utf-8"))
        corpus = json.loads(corpus_path.read_text(encoding="utf-8"))
        corpus_version = corpus.get("corpus_version", "1.0.0")

        auth_count = 0
        sec_count = 0
        with self._connect() as conn:
            for auth in inventory.get("authorities", []):
                conn.execute(
                    """
                    INSERT OR REPLACE INTO authorities
                    (id, title, short_name, tier, hierarchy_level, jurisdiction, citation,
                     effective_date, repeal_date, source_url, source_reliability, verification_status)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        auth["id"],
                        auth["title"],
                        auth["short_name"],
                        auth["tier"],
                        auth["hierarchy_level"],
                        auth["jurisdiction"],
                        auth["citation"],
                        auth["effective_date"],
                        auth.get("repeal_date"),
                        auth["source_url"],
                        auth["source_reliability"],
                        auth["verification_status"],
                    ),
                )
                auth_count += 1

            for sec in corpus.get("sections", []):
                content_hash = hashlib.sha256(sec["text"].encode("utf-8")).hexdigest()
                conn.execute(
                    """
                    INSERT OR REPLACE INTO sections
                    (section_id, authority_id, section_number, title, tier, hierarchy_level,
                     effective_date, superseded_date, source_url, text, keywords_json,
                     cross_references_json, content_hash, corpus_version)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        sec["section_id"],
                        sec["authority_id"],
                        sec["section_number"],
                        sec["title"],
                        sec["tier"],
                        sec["hierarchy_level"],
                        sec["effective_date"],
                        sec.get("superseded_date"),
                        sec["source_url"],
                        sec["text"],
                        json.dumps(sec.get("keywords", [])),
                        json.dumps(sec.get("cross_references", [])),
                        content_hash,
                        corpus_version,
                    ),
                )
                sec_count += 1
        return {"authorities_loaded": auth_count, "sections_loaded": sec_count}

    @staticmethod
    def _tokenize(text: str) -> List[str]:
        return re.findall(r"[a-z0-9]+", text.lower())

    def search(
        self,
        query: str,
        as_of_date: Optional[str] = None,
        top_k: int = 5,
    ) -> List[Dict[str, Any]]:
        """Hybrid retrieval: exact section-number match + keyword overlap + TF-IDF score,
        respecting historical effective_date / superseded_date and authority hierarchy."""
        query_tokens = self._tokenize(query)
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT s.*, a.title AS authority_title, a.short_name, a.citation, a.jurisdiction
                FROM sections s
                JOIN authorities a ON s.authority_id = a.id
                """
            ).fetchall()

        candidates: List[Dict[str, Any]] = []
        for r in rows:
            d = dict(r)
            if as_of_date:
                if d["effective_date"] > as_of_date:
                    continue
                if d["superseded_date"] and d["superseded_date"] <= as_of_date:
                    continue
            else:
                # Default to currently active law unless historical version explicitly matched
                if d["superseded_date"] is not None:
                    continue
            candidates.append(d)

        if not candidates:
            return []

        # Compute IDF across active candidates
        doc_tokens_list = []
        df: Dict[str, int] = {}
        for c in candidates:
            kws = " ".join(json.loads(c["keywords_json"]))
            tokens = self._tokenize(f"{c['section_number']} {c['title']} {kws} {c['text']}")
            doc_tokens_list.append(tokens)
            for t in set(tokens):
                df[t] = df.get(t, 0) + 1

        n_docs = len(candidates)
        scored: List[Tuple[float, Dict[str, Any]]] = []
        q_lower = query.lower()

        for c, tokens in zip(candidates, doc_tokens_list):
            if not tokens:
                continue
            tf_counts: Dict[str, int] = {}
            for t in tokens:
                tf_counts[t] = tf_counts.get(t, 0) + 1

            score = 0.0
            for qt in query_tokens:
                if qt in tf_counts:
                    tf = 1.0 + math.log(tf_counts[qt])
                    idf = math.log(1.0 + n_docs / (1.0 + df.get(qt, 0)))
                    score += tf * idf

            # Boost exact section number mention (e.g., "74(2)", "81", "94", "101", "Rule 33")
            sec_norm = c["section_number"].lower().replace(" ", "")
            if sec_norm and sec_norm in q_lower.replace(" ", ""):
                score += 12.0

            # Boost keyword phrase match
            for kw in json.loads(c["keywords_json"]):
                if kw.lower() in q_lower:
                    score += 3.5

            # Slight hierarchy tie-breaker (lower hierarchy_level = higher authority)
            if score > 0:
                score += max(0.0, (9 - c["hierarchy_level"]) * 0.15)
                c["retrieval_score"] = round(score, 3)
                scored.append((score, c))

        scored.sort(key=lambda x: x[0], reverse=True)
        return [item[1] for item in scored[:top_k]]

    def get_section(self, section_id: str) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT s.*, a.title AS authority_title, a.short_name, a.citation, a.jurisdiction
                FROM sections s
                JOIN authorities a ON s.authority_id = a.id
                WHERE s.section_id = ?
                """,
                (section_id,),
            ).fetchone()
            return dict(row) if row else None

    def list_all_authorities(self) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM authorities ORDER BY hierarchy_level ASC, title ASC"
            ).fetchall()
            return [dict(r) for r in rows]

    def list_learning_queue(self) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM learning_queue ORDER BY queue_id DESC"
            ).fetchall()
            return [dict(r) for r in rows]
