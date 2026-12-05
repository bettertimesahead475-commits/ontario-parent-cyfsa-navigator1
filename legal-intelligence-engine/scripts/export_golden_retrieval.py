"""Export golden retrieval and citation outputs for the TypeScript port.

Loads the bundled seed corpus into a temporary SQLite database, then records:
- every section row the search joins over (the pure TypeScript functions take these rows as input),
- search results for a range of queries, dates and top_k values,
- citation verification results.

Run from this directory:  PYTHONPATH=. python3 scripts/export_golden_retrieval.py
Writes ../shared/legal-intelligence/fixtures/retrieval.golden.json
"""
import json
import tempfile
from pathlib import Path

from src.kb.citation_verifier import CitationVerifier
from src.kb.store import LegalKnowledgeStore

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT.parent / "shared/legal-intelligence/fixtures/retrieval.golden.json"

tmp = Path(tempfile.mkdtemp()) / "golden.sqlite3"
store = LegalKnowledgeStore(tmp)
store.load_from_json(ROOT / "data/legal_authority_inventory.json", ROOT / "data/seed_corpus.json")

# ORDER BY s.rowid matches the candidate order search() sees (insertion order). Ties in
# score are broken by that order, so the TypeScript port must receive rows in the same order.
with store._connect() as conn:
    rows = []
    for r in conn.execute(
        """
        SELECT s.*, a.title AS authority_title, a.short_name, a.citation, a.jurisdiction
        FROM sections s JOIN authorities a ON s.authority_id = a.id
        ORDER BY s.rowid
        """
    ).fetchall():
        d = dict(r)
        d["keywords"] = json.loads(d.pop("keywords_json"))
        d["cross_references"] = json.loads(d.pop("cross_references_json"))
        rows.append(d)

queries = [
    "What is the 5-day rule after apprehension?",
    "CYFSA s. 88 place of safety",
    "section 74(2) best interests",
    "Rule 33 family law timelines",
    "interim society care limit 12 months",
    "complaint to the Society response 7 days",
    "children's aid society duty to report",
    "xyzzy nonsense query with no matches",
    "",
    "Ontario Evidence Act hearsay business records",
    "Mental Health Act consent",
    "protection hearing settlement conference",
]
dates = [None, "2019-01-01", "2024-06-30", "2026-06-01"]
search = []
for q in queries:
    for as_of in dates:
        for top_k in (3, 5, 10):
            hits = store.search(q, as_of_date=as_of, top_k=top_k)
            search.append({
                "query": q,
                "as_of_date": as_of,
                "top_k": top_k,
                "results": [{"section_id": h["section_id"], "retrieval_score": h.get("retrieval_score")} for h in hits],
            })

with store._connect() as conn:
    authority_citations = [r["citation"] for r in conn.execute("SELECT citation FROM authorities").fetchall()]

verifier = CitationVerifier(store)
citation_texts = [
    "Under CYFSA s. 88(1) the child must be brought before the court.",
    "CYFSA section 74(2) applies, and so does CYFSA s. 999.",
    "See Rule 33(1) and Rule 999 of the Family Law Rules.",
    "The case 2024 SCC 1 and 2020 ONCA 5 are relevant. Also 2019 ONSC 77.",
    "No citations in this sentence.",
]
citations = []
for t in citation_texts:
    v, u = verifier.check_user_or_draft_citations(t)
    citations.append({"text": t, "verified": v, "unverified": u})

section_lookup = []
for sec_id in [rows[0]["section_id"], rows[-1]["section_id"], "does-not-exist"]:
    s = store.get_section(sec_id)
    section_lookup.append({"section_id": sec_id, "found": s is not None})

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps({"rows": rows, "authority_citations": authority_citations, "search": search, "citations": citations, "lookup": section_lookup},
                          indent=1, ensure_ascii=False, sort_keys=True, default=str) + "\n")
print("wrote", OUT, len(rows), "rows,", len(search), "search cases,", len(citations), "citation cases")
