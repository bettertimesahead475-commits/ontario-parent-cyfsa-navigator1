from __future__ import annotations

from pathlib import Path
from typing import Any, Dict

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel

from src.deadlines.calculator import DeadlineCalculator
from src.kb.ingestion import LegalIngestionPipeline
from src.kb.store import LegalKnowledgeStore
from src.models import ChatRequest, ChatResponse, DeadlineRequest, DeadlineResponse
from src.reasoning.engine import LegalReasoningEngine


BASE_DIR = Path(__file__).resolve().parents[2]
DB_PATH = BASE_DIR / "data" / "cyfsa_kb.sqlite3"
INVENTORY_PATH = BASE_DIR / "data" / "legal_authority_inventory.json"
CORPUS_PATH = BASE_DIR / "data" / "seed_corpus.json"
WEB_INDEX = BASE_DIR / "web" / "index.html"

store = LegalKnowledgeStore(DB_PATH)
store.load_from_json(INVENTORY_PATH, CORPUS_PATH)
ingestion = LegalIngestionPipeline(store)
engine = LegalReasoningEngine(store)
deadline_calc = DeadlineCalculator()

app = FastAPI(
    title="CYFSA Navigator — Ontario Child Protection Legal Intelligence Engine",
    version="1.0.0-prototype",
    description="Modular, independently testable legal intelligence chatbot prototype for CYFSA Navigator.",
)


class LearningSubmission(BaseModel):
    submitted_by: str
    authority_title: str
    section_number: str
    proposed_text: str
    source_url: str
    effective_date: str


@app.get("/", response_class=HTMLResponse)
def index() -> FileResponse:
    # Serve the bundled static prototype page as a file. It is never built from request
    # data, and it is not part of the Navigator app.
    if not WEB_INDEX.is_file():
        raise HTTPException(status_code=404, detail="UI not found.")
    return FileResponse(WEB_INDEX, media_type="text/html; charset=utf-8")


@app.get("/api/health")
def health() -> Dict[str, Any]:
    return {
        "status": "ok",
        "service": "cyfsa-navigator-legal-engine",
        "authorities_count": len(store.list_all_authorities()),
        "isolation_mode": "standalone_read_only_prototype",
    }


@app.get("/api/authorities")
def list_authorities() -> Dict[str, Any]:
    return {"authorities": store.list_all_authorities()}


@app.post("/api/chat", response_model=ChatResponse)
def chat(req: ChatRequest) -> ChatResponse:
    return engine.analyze(req)


@app.post("/api/deadlines", response_model=DeadlineResponse)
def deadlines(req: DeadlineRequest) -> DeadlineResponse:
    return deadline_calc.calculate(req)


@app.post("/api/kb/submit")
def submit_learning_item(sub: LearningSubmission) -> Dict[str, Any]:
    return ingestion.submit_to_learning_queue(
        submitted_by=sub.submitted_by,
        authority_title=sub.authority_title,
        section_number=sub.section_number,
        proposed_text=sub.proposed_text,
        source_url=sub.source_url,
        effective_date=sub.effective_date,
    )


@app.get("/api/kb/queue")
def get_learning_queue() -> Dict[str, Any]:
    return {"items": store.list_learning_queue()}
