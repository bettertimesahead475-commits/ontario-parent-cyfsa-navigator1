"""Export golden outputs for the learning-queue source check.

Run from this directory:  PYTHONPATH=. python3 scripts/export_golden_ingestion.py
Writes ../shared/legal-intelligence/fixtures/ingestion.golden.json
"""
import json
from pathlib import Path

from src.kb.ingestion import ALLOWED_OFFICIAL_DOMAINS, LegalIngestionPipeline

OUT = Path(__file__).resolve().parents[2] / "shared/legal-intelligence/fixtures/ingestion.golden.json"

urls = [
    "https://www.ontario.ca/laws/statute/17c14",
    "https://ONTARIO.CA/laws/regulation/990114",
    "https://www.canlii.org/en/on/onca/doc/2020/2020onca5/2020onca5.html",
    "https://evil-ontario.ca.example.com/fake",
    "https://example.com/ontario.ca",
    "https://www.ipc.on.ca/",
    "https://www.google.com/search?q=cyfsa",
    "",
    "https://scc-csc.ca/x",
    "https://lso.ca.phish.net/",
    "https://ontario.ca.evil.example/",
    "https://notontario.ca/",
    "mailto:someone@ontario.ca",
    "https://user@ontario.ca.attacker.net/x",
    "https://WWW.OntarioCourts.ca/",
    "https://ontario.ca./laws",
]
out = {
    "domains": list(ALLOWED_OFFICIAL_DOMAINS),
    "urls": [{"url": u, "authoritative": LegalIngestionPipeline.is_authoritative_url(u)} for u in urls],
}
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps(out, indent=1, sort_keys=True) + "\n")
print("wrote", OUT, len(urls), "urls")
