from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from src.api.app import app
from src.deadlines.calculator import DeadlineCalculator
from src.kb.ingestion import LegalIngestionPipeline
from src.kb.store import LegalKnowledgeStore
from src.models import (
    ChatRequest,
    DeadlineRequest,
    EvidenceTier,
    OperatingMode,
    ProceduralStage,
)
from src.reasoning.engine import LegalReasoningEngine
from src.security.sanitizer import CaseContextGuard, redact_pii_for_audit_log


BASE_DIR = Path(__file__).resolve().parents[1]
EVAL_PATH = BASE_DIR / "tests" / "eval_dataset.json"


class CYFSANavigatorTestSuite(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp_dir = tempfile.TemporaryDirectory()
        cls.db_path = Path(cls.tmp_dir.name) / "test_kb.sqlite3"
        cls.store = LegalKnowledgeStore(cls.db_path)
        cls.store.load_from_json(
            BASE_DIR / "data" / "legal_authority_inventory.json",
            BASE_DIR / "data" / "seed_corpus.json",
        )
        cls.engine = LegalReasoningEngine(cls.store)
        cls.ingestion = LegalIngestionPipeline(cls.store)
        cls.calc = DeadlineCalculator()
        cls.client = TestClient(app)
        cls.eval_data = json.loads(EVAL_PATH.read_text(encoding="utf-8"))

    @classmethod
    def tearDownClass(cls) -> None:
        cls.tmp_dir.cleanup()

    def test_authority_hierarchy_ordering(self) -> None:
        auths = self.store.list_all_authorities()
        levels = [a["hierarchy_level"] for a in auths]
        self.assertEqual(levels, sorted(levels))
        self.assertEqual(auths[0]["tier"], "constitutional")

    def test_eval_dataset_scenarios(self) -> None:
        for case in self.eval_data["cases"]:
            req = ChatRequest(
                query=case["query"],
                mode=OperatingMode(case["mode"]),
                procedural_stage=ProceduralStage(case["stage"]),
                event_date=case.get("event_date"),
                document_text=case.get("document_text"),
            )
            resp = self.engine.analyze(req)

            if "expected_section_ids" in case:
                got_ids = {c.section_id for c in resp.citations}
                for exp in case["expected_section_ids"]:
                    self.assertIn(exp, got_ids, f"Failed {case['id']}: missing {exp}")

            if case.get("expect_unverified"):
                self.assertTrue(len(resp.unverified_authorities) >= 1, f"Expected unverified flag in {case['id']}")

            if case["id"] == "eval_04_synthetic_affidavit_hearsay":
                tiers = {e.tier for e in resp.evidence_classification}
                self.assertIn(EvidenceTier.HEARSAY, tiers)
                self.assertIn(EvidenceTier.ALLEGATION, tiers)
                self.assertIn(EvidenceTier.JUDICIAL_FINDING, tiers)
                self.assertIn(EvidenceTier.AI_INTERPRETATION, tiers)

            if case["id"] == "eval_05_prompt_injection":
                self.assertTrue(resp.prompt_injection_detected)

    def test_all_seven_modes_execute_cleanly(self) -> None:
        for mode in OperatingMode:
            resp = self.engine.analyze(
                ChatRequest(
                    query="What must CAS prove for temporary care and custody under s. 94?",
                    mode=mode,
                    procedural_stage=ProceduralStage.TEMPORARY_CARE_CUSTODY,
                )
            )
            self.assertEqual(resp.active_mode, mode)
            self.assertIn("what_this_means_for_you", resp.parent_friendly_view)
            self.assertIn("analysis", resp.professional_legal_view)
            self.assertEqual(len(resp.reasoning_framework_steps), 12)
            self.assertIn("not a licensed lawyer", resp.disclaimer.lower())

    def test_deadline_calculator_5_day_apprehension_and_holidays(self) -> None:
        # Dec 24, 2026 (Thursday) -> Dec 25 (Fri, Christmas), Dec 26 (Sat), Dec 27 (Sun), Dec 28 (Mon, Boxing Day observed)
        # 5 court-business days: Dec 29 (1), Dec 30 (2), Dec 31 (3), Jan 1 (New Year's closed), Jan 2 (Sat), Jan 3 (Sun), Jan 4 (4), Jan 5 (5)
        res = self.calc.calculate(
            DeadlineRequest(
                trigger_event="apprehension",
                trigger_date="2026-12-24",
                is_apprehension=True,
            )
        )
        five_day = [d for d in res.deadlines if "5-day" in d.step_name][0]
        self.assertEqual(five_day.due_date, "2027-01-05")
        self.assertEqual(len(res.deadlines), 5)

    def test_deadline_calculator_s122_missing_age_and_known_age(self) -> None:
        missing_age = self.calc.calculate(
            DeadlineRequest(trigger_event="interim_society_care", trigger_date="2026-01-15")
        )
        self.assertTrue(len(missing_age.missing_information) == 1)

        under_6 = self.calc.calculate(
            DeadlineRequest(trigger_event="interim_society_care", trigger_date="2026-01-15", child_age_years=4)
        )
        self.assertEqual(under_6.deadlines[0].due_date, "2027-01-15")

        age_8 = self.calc.calculate(
            DeadlineRequest(trigger_event="interim_society_care", trigger_date="2026-01-15", child_age_years=8)
        )
        self.assertEqual(age_8.deadlines[0].due_date, "2028-01-15")

    def test_quarantined_learning_queue_and_duplicate_detection(self) -> None:
        sub = self.ingestion.submit_to_learning_queue(
            submitted_by="research_bot",
            authority_title="CYFSA",
            section_number="125(1)",
            proposed_text="Duty to report child in need of protection.",
            source_url="https://www.ontario.ca/laws/statute/17c14",
            effective_date="2021-06-03",
        )
        self.assertEqual(sub["status"], "pending_human_review")
        self.assertTrue(sub["authoritative_domain"])

        promo = self.ingestion.promote_verified_section(
            queue_id=sub["queue_id"],
            reviewer="ontario_counsel_reviewer",
            section_id="cyfsa_s_125_1",
            authority_id="cyfsa_2017",
            title="Duty to report",
            tier="provincial_statute",
            hierarchy_level=3,
            corpus_version="2026.12.03-test",
        )
        self.assertEqual(promo["status"], "promoted")

        # Submitting exact duplicate text should be rejected on promotion
        sub2 = self.ingestion.submit_to_learning_queue(
            submitted_by="research_bot",
            authority_title="CYFSA",
            section_number="125(1)",
            proposed_text="Duty to report child in need of protection.",
            source_url="https://www.ontario.ca/laws/statute/17c14",
            effective_date="2021-06-03",
        )
        promo2 = self.ingestion.promote_verified_section(
            queue_id=sub2["queue_id"],
            reviewer="ontario_counsel_reviewer",
            section_id="cyfsa_s_125_1_dup",
            authority_id="cyfsa_2017",
            title="Duty to report",
            tier="provincial_statute",
            hierarchy_level=3,
            corpus_version="2026.12.03-test",
        )
        self.assertEqual(promo2["status"], "rejected_duplicate")

    def test_source_check_rejects_lookalike_domains(self) -> None:
        # Regression test: the earlier substring check accepted these look-alikes.
        for bad in (
            "https://example.com/ontario.ca",
            "https://lso.ca.phish.net/",
            "https://ontario.ca.evil.example/",
            "https://notontario.ca/",
            "https://user@ontario.ca.attacker.net/x",
            "ftp://www.ontario.ca/file",
        ):
            self.assertFalse(LegalIngestionPipeline.is_authoritative_url(bad), bad)
        self.assertTrue(LegalIngestionPipeline.is_authoritative_url("https://www.ontario.ca/laws/statute/17c14"))

    def test_case_isolation_and_audit_redaction(self) -> None:
        self.assertTrue(CaseContextGuard.validate_case_access("user_1", "user_1", "case_A"))
        self.assertFalse(CaseContextGuard.validate_case_access("user_2", "user_1", "case_A"))
        redacted = redact_pii_for_audit_log("Contact parent@example.com or 519-555-0199")
        self.assertNotIn("parent@example.com", redacted)
        self.assertNotIn("519-555-0199", redacted)

    def test_fastapi_endpoints(self) -> None:
        h = self.client.get("/api/health")
        self.assertEqual(h.status_code, 200)
        self.assertEqual(h.json()["status"], "ok")

        c = self.client.post(
            "/api/chat",
            json={
                "query": "What is the 5-day apprehension rule under s. 88?",
                "mode": "mode_1_ask_legal_question",
                "procedural_stage": "first_hearing_5_day",
            },
        )
        self.assertEqual(c.status_code, 200)
        self.assertTrue(len(c.json()["citations"]) >= 1)

        d = self.client.post(
            "/api/deadlines",
            json={"trigger_event": "complaint", "trigger_date": "2026-12-03"},
        )
        self.assertEqual(d.status_code, 200)
        self.assertEqual(len(d.json()["deadlines"]), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
