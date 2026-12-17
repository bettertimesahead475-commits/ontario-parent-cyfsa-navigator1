import { reportStampPrintStyles } from "../utils/reportStamp";
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import FinalCaseAssessment from "./FinalCaseAssessment";
import { finishPrintWindow } from "../utils/printWindow";
import { useAppReset } from "../hooks/useAppReset";
import { trackEvent } from "../lib/analytics";
import { motion, AnimatePresence } from "motion/react";
import PaperDocumentScanner from "./PaperDocumentScanner";
import React, { useState, useRef, useEffect, useMemo, useCallback } from "react";
import { AnalysisReport, SavedBrief } from "../types";
import { apiFetch, safeReadJson, ApiResponseError, readAnalysisEventStream, readAnalysisResponse, pollAnalysisJob, STREAM_INTERRUPTED, type AnalysisJobSnapshot } from "../utils/api";
import { attachOriginalToWorkspace, currentQueueOwner, syncAnalysisToWorkspace } from "../utils/caseWorkspace/durableQueue";
import { legacyWorkspaceFixtureEnabled } from "../utils/caseWorkspace/legacyE2EHarness";
import { captureAnalysisWorkspaceTarget, localDocumentIdentity, saveBrowserWorkspaceDocument, type AnalysisWorkspaceTarget, type LocalDocument } from "../utils/caseWorkspace/localWorkspace";
import { forgetAnalysisRecoveryTarget, readAnalysisRecoveryTarget, saveAnalysisRecoveryTarget, verifiedDocumentKey } from "../utils/caseWorkspace/analysisRecoveryTarget";
import { aggregateCaseTimeline } from "../utils/caseWorkspace/timelineAggregation";
import { signInMinimal } from "../utils/firebase";
import { requireCompleteExtraction } from "../utils/extractionCompleteness";
import {
  readSavedAnalysisJobId,
  saveAnalysisJobId,
  forgetAnalysisJobId,
  keepsSavedJobAfterError,
  recoveryStateFor,
  showsSavedJobBanner,
  recoveryCopy,
  analysisIdForRetry,
  type RecoveryState,
} from "../utils/analysisJobResume";
import { runAnalysisWithRetry, recoverAnalysisReport } from "../utils/analysisRetry";
import { newAnalysisJobId } from "../../shared/analyzerRetryPolicy";
import { useLocation } from "wouter";
import { creditPillLabel, normalizeCreditBalance, type CreditBalanceInfo } from "../utils/creditBalance";
import RedactionToggle from "./RedactionToggle";
import { useRedaction } from "../utils/redaction";
import FormattedReportText from "./FormattedReportText";
import { 
  Upload, 
  FileText, 
  AlertTriangle, 
  CheckCircle, 
  ShieldAlert, 
  Sparkles, 
  Scale, 
  Info, 
  RefreshCw, 
  Eye, 
  Download, 
  BookOpen, 
  Clock,
  Folder,
  FolderOpen,
  Send,
  Loader2,
  Trash2,
  Library,
  Check,
  Plus,
  MessageSquare,
  ChevronDown,
  ChevronRight,
  HelpCircle,
  FileCheck,
  Mic,
  Square,
  Printer,
  Briefcase,
  Save,
  Copy,
  ExternalLink,
  X,
  CloudUpload,
  ArrowRight
} from "lucide-react";
import { getUserKey } from "../utils/storage";
import { normalizeAnalysisReport } from "../utils/analysisReport";
import LocalCaseDocuments from "./LocalCaseDocuments";
import CaseReportRestore from "./CaseReportRestore";
import { ReportSections } from "./ReportSections";
import { FoldableSection } from "./FoldableSection";
import { REPORT_SECTIONS_UI_ENABLED, COURT_PREP_UI_ENABLED, PARENT_QA_UI_ENABLED, PARENT_REPORT_UI_ENABLED } from "../config/featureFlags";
import { renderParentReportHtml } from "../utils/parentReportPdf";
import { BUNDLED_STATUTE_ENTRIES, STATUTE_ROOT_URL, statuteDetailsFor } from "../utils/statuteReference";
import { containsTrigger } from "../../shared/glossaryMatch";
import { ParentReportSection } from "./ParentReportPanel";
import { EducationalQa } from "./EducationalQa";
import { CourtPrepWorkspace } from "./CourtPrepWorkspace";
import { reportSectionPrintStyle } from "../utils/reportSectionTheme";
import { renderReportSectionsHtml } from "../utils/reportSectionsHtml";
import { REDACTED_COPY_NOTICE, redactForExport } from "../../shared/exportRedaction";
import { isScored, renderForensicReportHtml } from "../utils/forensicPdfRenderer";
import { evidenceLabel } from "../utils/parentReportView";
import { formatLawyerCaseBriefText, renderLawyerCaseBriefHtml } from "../utils/caseBriefExport";
import {
  ParagraphListenButton,
  SectionListenButton,
  FullReportListenButton,
  NarrationBar,
} from "./narration";
import { AgencyComplianceMatrixView } from "./AgencyComplianceMatrixView";
import { buildComplianceMatrixFromReport } from "../../shared/complianceMatrixEngine";
import { useNarration } from "../hooks/useNarration";
import { extractReportSegments } from "../utils/narration/reportSegments";
import type { NarrationSegment } from "../utils/narration/types";
import { effectiveCitationStatus } from "../../shared/citationVerification";
import { effectiveQuoteStatus, QUOTE_DISPLAY } from "../../shared/quoteVerification";
import { isSecondReviewComplete } from "../../shared/reportContract";

/** Parent-facing names for the report sections the server validates and streams. */
const REPORT_SECTION_LABELS: Record<string, string> = {
  overview: "Document summary",
  redFlags: "Evidence findings",
  chronology: "Chronology & contradictions",
  guidance: "Preparation guidance",
  thresholds: "Statutory thresholds",
  timeline: "Procedural timelines & Charter issues",
};

/** Failures the server confirmed (job failed => credit released). Unknown outcomes are excluded. */
const UNCONFIRMED_OUTCOME_CODES = new Set(["RECOVERY_TIMEOUT", "NETWORK_ERROR", STREAM_INTERRUPTED, "ANALYSIS_IN_PROGRESS", "JOB_NOT_FOUND", "ANALYSIS_ALREADY_COMPLETED"]);

// Escapes a value for safe interpolation into the raw HTML strings the print/export
// views build (both as element text and inside HTML attributes like `class="..."`).
// Print reports embed AI-generated report fields (influenced by the content of an
// uploaded, potentially adversarial document) and even raw uploaded file names —
// both are attacker-reachable, so nothing here can be trusted to already be safe HTML.
function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string
  ));
}

// Renders **bold** markdown segments from AI-generated text as real React
// elements instead of raw HTML. The lawyer case brief bullets come straight
// from the model's analysis of an uploaded (and therefore untrusted/
// adversary-controllable) CAS document — injecting them via
// dangerouslySetInnerHTML would let a maliciously crafted document coerce
// the model into emitting live, executable HTML in the parent's browser.
function renderBoldText(text: string): React.ReactNode[] {
  return text.split(/(\*\*.*?\*\*)/g).map((part, i) =>
    part.startsWith("**") && part.endsWith("**") && part.length >= 4
      ? <strong key={i}>{part.slice(2, -2)}</strong>
      : <React.Fragment key={i}>{part}</React.Fragment>
  );
}

interface OrganizedFile {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  category: "CAS Correspondence" | "Court Filings" | "Evidence & Loggers" | "Children Services" | "Parenting Identity";
  uploadedAt: string;
  content: string; // Plaintext content or base64 representation
  originalContent?: string; // Preserve uploaded bytes when content becomes extracted text.
  analysisStatus: "pending" | "analyzing" | "completed" | "failed";
  analysisReport?: AnalysisReport;
  // Why the last analysis attempt failed, as reported by the server (shown to the parent).
  analysisError?: string;
  // The analysis id this file was last started under, kept until it completes. Saved with the file list, so a
  // Retry after a reload reuses it too (see analysisIdForRetry).
  analysisId?: string;
  // Legacy local workspace retains structural page attribution. Persistent UUIDs
  // are issued only by the matter-scoped document API, never invented here.
  sourcePages?: { pageNumber: number; text: string; extractionMethod: string; checksum: string }[];
}

function toLocalDocument(file: OrganizedFile): LocalDocument {
  // A renamed transcript can contain text rather than the original PDF bytes. Don't present it as an original.
  const supplied = file.originalContent ?? file.content;
  const originalContent = file.mimeType === "text/plain" || /^[A-Za-z0-9+/]+={0,2}$/.test(supplied)
    ? supplied : null;
  return { filename: file.name, mimeType: file.mimeType, originalContent, uploadedAt: file.uploadedAt };
}

function saveUploadedToWorkspace(target: AnalysisWorkspaceTarget | null, file: OrganizedFile): string {
  if (!target) return file.id;
  const document = toLocalDocument(file);
  const documentId = localDocumentIdentity(document, file.id)!;
  void saveBrowserWorkspaceDocument(target, documentId, document);
  return documentId;
}

function saveCompletedToWorkspace(
  target: AnalysisWorkspaceTarget | null, mode: "basic" | "deep", report: AnalysisReport,
  text: string, file?: OrganizedFile, recoveredDocumentId?: string,
) {
  const readableText = verifiedDocumentKey(text) ? text : "";
  const document = file && toLocalDocument(file);
  const documentId = recoveredDocumentId ?? (file && document ? localDocumentIdentity(document, file.id) : undefined);
  if (import.meta.env.DEV && legacyWorkspaceFixtureEnabled()) {
    // Legacy integration tests use synthetic Firebase accounts and a fake in-memory backend only.
    syncAnalysisToWorkspace({ mode, report, text: readableText }, apiFetch);
    if (document) attachOriginalToWorkspace({ ...document, extractedText: readableText }, apiFetch);
  }
  return saveBrowserWorkspaceDocument(target, documentId, document, readableText, { mode, report });
}

interface RAGChatMessage {
  id: string;
  sender: "user" | "ai";
  text: string;
  timestamp: string;
  citations?: { name: string; category: string; score: number }[];
}

// Ontario child welfare & Family Court statutory terminology glossary definitions
const GLOSSARY_TERMS = [
  {
    term: "CYFSA",
    abbreviation: "Ontario Welfare Act",
    definition: "The Child, Youth and Family Services Act, 2017. Ontario's primary children protective statute carrying absolute standards for child risk, access rights, and court procedures.",
    section: "S.O. 2017, c. 14",
    triggers: ["cyfsa", "services act", "child welfare"]
  },
  {
    term: "Section 74",
    abbreviation: "Protection Grounds",
    definition: "Specifies the rigorous 16 protection grounds where a child might be found 'in need of protection'. CAS is required to prove these with first-hand factual observations.",
    section: "CYFSA, s. 74",
    triggers: ["section 74", "s.74", "protection grounds", "child in need of protection"]
  },
  {
    term: "Hearsay",
    abbreviation: "Admissibility",
    definition: "Oral or written unsworn out-of-court claims stated by someone not present for cross-examination. In protection hearings, generic hearsay (such as worker summarizing an anonymous neighbor) holds low evidentiary weight unless corroborated by direct logs.",
    section: "Ontario Evidence Act",
    triggers: ["hearsay", "unconfirmed rumor", "worker told me that", "neighbor said", "anonymous call"]
  },
  {
    term: "Double Hearsay",
    abbreviation: "Verbal Chains",
    definition: "An unverified statement embedded inside another unverified claim (e.g., CAS worker asserts a father's sister said a neighbor observed something). Double hearsay is heavily restricted as primary evidence under Ontario Family Court Rules.",
    section: "Ontario family defense laws",
    triggers: ["double hearsay", "landlord tells worker neighbors reported", "friend told worker a cousin said"]
  },
  {
    term: "Section 94(2) Onus",
    abbreviation: "Burden of Proof",
    definition: "Forces CAS to satisfy the complete legal burden/onus of proof during interim removals. The parent does NOT carry the burden of proving children are safe; CAS must prove a risk exists.",
    section: "CYFSA, s. 94(2)",
    triggers: ["onus", "burden of proof", "s.94(2)", "interim care"]
  },
  {
    term: "Part X Access",
    abbreviation: "Records Access",
    definition: "Guarantees parents the legal right to ask for, audit, and request corrections on internal CAS records, visitation logs, database notes, and caseworker contact sheets.",
    section: "CYFSA, Part X",
    triggers: ["part x", "records access", "disclosure request", "withholding files", "cas records"]
  },
  {
    term: "Section 81 Removal",
    abbreviation: "Apprehension Standard",
    definition: "Permits uninvited entry and emergency child apprehension ONLY upon establishing 'imminent risk of serious body/medical harm'. General untidiness fails this high statutory threshold.",
    // FIX (flagged in audit): the exact subsection was stated as settled fact without
    // verification. s.81 covers this general area but the precise subsection needs
    // confirmation against the actual statute or with counsel before being relied on.
    section: "CYFSA, s. 81 (exact subsection unverified — confirm with counsel)",
    triggers: ["section 81", "apprehend", "removed", "imminent risk", "s.81", "apprehension"]
  },
  {
    term: "300-Day Presumption",
    abbreviation: "CLRA Parentage",
    definition: "Presumes parentage of a child if birth occurs within 300 days of relationship separation or cohabitation ending. CAS must proactively assess and serve them as formal parties.",
    // FIX (flagged in audit): same issue — unverified exact subsection presented as fact.
    section: "CLRA, s. 8 (exact subsection unverified — confirm with counsel)",
    triggers: ["300-day", "300 days", "parentage rule", "relationship ending", "clra"]
  },
  {
    term: "Supporting Children's Futures / Supporting Children and Students Acts",
    abbreviation: "Ombudsman & monitoring rights",
    // FIX (flagged in audit): these are two separate acts passed a year apart, not one
    // "SCFA 2024" amendment. Bill 188 (2024) amended CYFSA Part II re: children's rights to
    // be informed about the Ombudsman; Bill 33 (2025) separately expanded the Ombudsman's own
    // mandate to investigate CAS and licensed-provider services under CYFSA.
    definition: "Bill 188, Supporting Children's Futures Act, 2024 (Royal Assent June 2024) requires CAS to inform children of their right to contact the Ontario Ombudsman. Bill 33, Supporting Children and Students Act, 2025, separately expanded the Ombudsman's own mandate to investigate complaints about CAS and licensed residential providers.",
    section: "S.O. 2024, c. 17 (Bill 188) and S.O. 2025, c. 12, Sched. 4 (Bill 33) — cite separately, never combined",
    triggers: ["scfa", "futures act", "children's futures", "ombudsman", "bill 33"]
  }
];

export default function DocumentAnalyzerTab() {
  const { resetAll } = useAppReset();
  const [, setLocation] = useLocation();
  
  // Redaction support
  const { enabled: redactionEnabled, toggle: toggleRedaction, redactDocumentText } = useRedaction();
  const [originalDocumentText, setOriginalDocumentText] = useState<string>("");
  const [knownNamesToRedact, setKnownNamesToRedact] = useState<string[]>([]);
  
  // Save status indicator
  const [saveStatus, setSaveStatus] = useState<string | null>(null);

  // Initialize and load saved progress from localStorage
  const parsedProg = (() => {
    try {
      const saved = localStorage.getItem(getUserKey("OPA_DOC_ANALYZER_PROGRESS") || "OPA_DOC_ANALYZER_PROGRESS");
      return saved ? JSON.parse(saved) : null;
    } catch (e) {
      console.error("Failed to parse progress from localStorage", e);
      return null;
    }
  })();

  // Foldable Section component

  // Findings start open, as on the Vercel site, so the whole report is visible without clicking. Each section still folds.
  const [openReportSections, setOpenReportSections] = useState({
    redFlags: true,
    timeline: true,
    thresholds: true,
    verify: true,
    missing: true,
    questions: true,
  });
  const [factCheckEnabled, setFactCheckEnabled] = useState(false);

  // Organized Custom File Repository State (Client-Side State with robust defaults)
  const [organizedFiles, setOrganizedFiles] = useState<OrganizedFile[]>(() => {
    return parsedProg?.organizedFiles || [];
  });
  const organizedFilesRef = useRef(organizedFiles);
  organizedFilesRef.current = organizedFiles;
  const [selectedFileId, setSelectedFileId] = useState<string | null>(() => {
    return parsedProg?.selectedFileId || null;
  });
  const [activeFolder, setActiveFolder] = useState<string | null>(() => {
    return parsedProg?.activeFolder || null;
  });
  const [customUploadError, setCustomUploadError] = useState<string>("");
  // Bumped on every rejection so a repeated message remounts the alert and is announced again.
  const [uploadErrorAttempt, setUploadErrorAttempt] = useState(0);
  const showUploadError = (message: string) => {
    setCustomUploadError(message);
    setUploadErrorAttempt(n => n + 1);
  };
  const [bulkProgress, setBulkProgress] = useState<string>("");
  const [isBulkAnalyzing, setIsBulkAnalyzing] = useState<boolean>(false);

  // Report Text-to-Speech Narration
  const narration = useNarration();

  // Stop playback if document selection changes
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("opa-doc-analyzer-file-changed"));
  }, [selectedFileId]);

  // Case Chat Pipeline State
  const [ragChatMessages, setRAGChatMessages] = useState<RAGChatMessage[]>(() => {
    return parsedProg?.ragChatMessages || [
      {
        id: "welcome-1",
        sender: "ai",
        text: "Hello! I am your interactive **CYFSA Navigator Case Assistant**. I scan across all the files in your **Case File Organizer** concurrently to answer complex procedural, evidentiary, and rights questions.\n\nType a query or select a sample question below. I will synthesize an answer backed by exact source references in seconds!",
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      }
    ];
  });
  const [chatInput, setChatInput] = useState<string>("");
  const [isRAGQuerying, setIsRAGQuerying] = useState<boolean>(false);
  // Cross-Document Case Timeline: merges every document in the case vault into one
  // sourced, dated timeline and flags conflicts/open items between them. See
  // /api/case-timeline in api/_server.ts for the rules this must follow (never invent a
  // date/quote/citation; open items only when one document promises something a later
  // document silently drops; the parent's own framing is never adopted beyond what the
  // documents themselves show).
  const [caseTimeline, setCaseTimeline] = useState<any | null>(null);
  const [isBuildingTimeline, setIsBuildingTimeline] = useState<boolean>(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  // Free-text box for the parent's own account of events — this is what lets the timeline
  // check a specific claim ("they paid me $2,000 for the recording") against the documents,
  // the same way a real conversation catches an overstated or unconfirmed claim. Without
  // this, the tool can only compare documents against each other, not against what the
  // parent actually believes happened.
  const [parentClaimsInput, setParentClaimsInput] = useState<string>("");
  // The paid build asks first. Nothing is sent until the parent confirms the disclosed cost.
  const [timelineConfirmOpen, setTimelineConfirmOpen] = useState<boolean>(false);

  const handleBuildCaseTimeline = async () => {
    // A second start while one is running would be a duplicate charge; refuse it.
    if (isBuildingTimeline) return;
    const docsForTimeline = organizedFiles
      .filter(f => f.content && f.content.trim().length > 0)
      .map(f => ({ name: f.name, text: f.content }));

    if (docsForTimeline.length < 2) {
      setTimelineError("Add at least two documents with readable text to the case vault before building a cross-document timeline.");
      return;
    }

    setIsBuildingTimeline(true);
    setTimelineError(null);
    try {
      const res = await apiFetch("/api/case-timeline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documents: docsForTimeline, model: claudeModel, parentClaims: parentClaimsInput }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `Request failed (${res.status})`);
      }
      const data = await res.json();
      setCaseTimeline(data);
    } catch (e: any) {
      console.error("[case timeline] build failed:", e);
      setTimelineError(e?.message || "Failed to build the case timeline. Please try again.");
    } finally {
      setIsBuildingTimeline(false);
    }
  };
  // AI Engine model selection: Quick Document Review uses Claude Sonnet (claude-3-5-sonnet-20241022),
  // Forensic In-Depth uses Claude Opus (claude-3-opus-20240229). The server authoritatively
  // enforces this assignment so the frontend cannot override engine tier boundaries.
  const [analysisMode, setAnalysisMode] = useState<"fast" | "full">("fast");
  const [claudeModel, setClaudeModel] = useState<string>("claude-3-5-sonnet-20241022");
  const [claudeFocus, setClaudeFocus] = useState<string>("legal-auditor");

  // Explicit, resilient document processing state machine
  type AnalyzerProcessingState =
    | "IDLE"
    | "UPLOADING"
    | "AUTHENTICATING"
    | "EXTRACTING"
    | "VERIFYING_ACCESS"
    | "ANALYZING"
    | "VALIDATING"
    | "SAVING"
    | "COMPLETE"
    | "ERROR";

  const [analyzerState, setAnalyzerState] = useState<AnalyzerProcessingState>("IDLE");
  const [activeJobId, setActiveJobId] = useState<string | null>(() => readSavedAnalysisJobId());
  const [streamingProgress, setStreamingProgress] = useState<{
    stage: string;
    percent: number;
    message: string;
  }>({
    stage: "",
    percent: 0,
    message: "",
  });
  const [rateLimitCountdown, setRateLimitCountdown] = useState<number | null>(null);

  // Active Audit Visual State
  const [selectedReport, setSelectedReportState] = useState<AnalysisReport | null>(() => {
    return normalizeAnalysisReport(parsedProg?.selectedReport || null);
  });
  // Every report entering the results view is normalized, whichever path set it (fast analysis,
  // deep-scan merge, a saved report re-opened, or progress restored from localStorage).
  const setSelectedReport = React.useCallback(
    (next: AnalysisReport | null | ((prev: AnalysisReport | null) => AnalysisReport | null)) =>
      setSelectedReportState(prev => normalizeAnalysisReport(typeof next === "function" ? next(prev) : next)),
    []
  );
  const [isSingleAnalyzing, setIsSingleAnalyzing] = useState<boolean>(false);
  const [singleAnalysisError, setSingleAnalysisError] = useState<string>("");
  // Error code of the last failed run. Lets the UI say "nothing was charged" only when the server
  // confirmed the failure (a failed job releases its credit), not when the outcome is unknown.
  const [singleAnalysisErrorCode, setSingleAnalysisErrorCode] = useState<string | null>(null);
  // Bumped after the parent signs in again, so the saved job is polled once more (never restarted).
  const [jobResumeAttempt, setJobResumeAttempt] = useState(0);
  // Report sections the server has validated so far (real progress, from stream or job record).
  const [completedSections, setCompletedSections] = useState<string[]>([]);
  const [preliminaryBrief, setPreliminaryBrief] = useState<string>("");
  // True while a reloaded page follows an analysis that was started before the reload.
  const [isRecoveringJob, setIsRecoveringJob] = useState<boolean>(false);
  const [lastActivityAt, setLastActivityAt] = useState<number>(Date.now());
  const [isProcessingStalled, setIsProcessingStalled] = useState<boolean>(false);
  // Synchronous guard against a double click starting two analyses before state re-renders.
  const analysisInFlightRef = useRef(false);
  const foregroundAnalysisGate = useRef<Promise<void> | null>(null);
  const recoveryAnalysisGate = useRef<Promise<void> | null>(null);
  // FIFO for independent picker and paper-scanner submissions. Keep the existing parallel engine
  // inside one multi-file submission, but do not begin the next selection while this one runs.
  const pickerUploadChain = useRef<Promise<void>>(Promise.resolve());
  const pickerMountGeneration = useRef(0);
  useEffect(() => () => { pickerMountGeneration.current++; }, []);
  const stopWaitingRef = useRef(false);
  const applyJobProgress = React.useCallback((job: AnalysisJobSnapshot) => {
    setLastActivityAt(Date.now());
    setIsProcessingStalled(false);
    setCompletedSections(Object.keys(job.sections || {}));
    setStreamingProgress(prev => ({
      stage: job.currentStage || prev.stage || "reviewing_evidence",
      percent: typeof job.percent === "number" ? Math.max(prev.percent, job.percent) : prev.percent,
      message: job.message || prev.message || "Analyzing your document...",
    }));
  }, []);

  // Stalled processing detection: monitors liveness during long analysis runs
  useEffect(() => {
    if (!isSingleAnalyzing && !isRecoveringJob) {
      setIsProcessingStalled(false);
      return;
    }
    const timer = setInterval(() => {
      if (Date.now() - lastActivityAt > 35_000) {
        setIsProcessingStalled(true);
      } else {
        setIsProcessingStalled(false);
      }
    }, 5_000);
    return () => clearInterval(timer);
  }, [isSingleAnalyzing, isRecoveringJob, lastActivityAt]);

  // Countdown timer for rate-limit cooldown
  useEffect(() => {
    if (rateLimitCountdown === null || rateLimitCountdown <= 0) return;
    const timer = setInterval(() => {
      setRateLimitCountdown(prev => (prev && prev > 1 ? prev - 1 : null));
    }, 1000);
    return () => clearInterval(timer);
  }, [rateLimitCountdown]);

  // A reload (or a new tab) recovers the analysis that was running before it, from the server's
  // persisted job record. It never starts or pays for a new analysis.
  useEffect(() => {
    if (!activeJobId) return;
    let cancelled = false;
    let releaseRecovery!: () => void;
    const gate = new Promise<void>(resolve => { releaseRecovery = resolve; });
    recoveryAnalysisGate.current = gate;
    const release = () => {
      if (recoveryAnalysisGate.current === gate) recoveryAnalysisGate.current = null;
      releaseRecovery();
    };
    const clearActiveJob = () => {
      const owner = currentQueueOwner();
      if (owner) forgetAnalysisRecoveryTarget(owner, activeJobId);
      forgetAnalysisJobId();
      setActiveJobId(null);
    };
    setIsRecoveringJob(true);
    setSingleAnalysisErrorCode(null);
    setSingleAnalysisError("");
    setAnalyzerState("ANALYZING");
    setStreamingProgress({ stage: "reviewing_evidence", percent: 0, message: "Reconnecting to your analysis on the server..." });
    pollAnalysisJob(activeJobId, { isCancelled: () => cancelled, onProgress: applyJobProgress, fetcher: apiFetch })
      .then(async outcome => {
        if (cancelled) return;
        // A recovered report belongs to its saved request, not whichever file is selected or still processing.
        const owner = currentQueueOwner();
        const target = owner ? readAnalysisRecoveryTarget(owner, activeJobId) : null;
        const matchedFile = organizedFilesRef.current.find(f => f.analysisId === activeJobId && (!target || f.id === target.fileId))
          // The foreground view might have saved the completed report immediately before reloading.
          // Recover its original only if the retained file ID and its actual text hash both match.
          ?? (target?.documentId ? organizedFilesRef.current.find(f =>
            f.id === target.fileId && !f.analysisId && verifiedDocumentKey(f.content) === target.documentId
          ) : undefined);
        if (outcome.status === "completed") {
          setSelectedReport(outcome.report);
          setAnalyzerState("COMPLETE");
          setIsRecoveringJob(false);
          setIsSingleAnalyzing(false);
          setIsProcessingStalled(false);
          setOrganizedFiles(prev => prev.map(f =>
            f.id === matchedFile?.id && f.analysisId === activeJobId
              ? { ...f, analysisStatus: "completed", analysisReport: outcome.report, analysisError: undefined, analysisId: undefined }
              : f
          ));
          // No original bytes are assumed if the browser couldn't retain the file. The verified document key
          // still allows the same report to be restored from its case, without re-running or charging.
          if (target) await saveCompletedToWorkspace(target, target.mode, outcome.report, matchedFile?.content ?? "", matchedFile, target.localDocumentId);
        } else {
          setAnalyzerState("ERROR");
          setSingleAnalysisErrorCode(outcome.error.code);
          const errMsg = outcome.error.message || "The analysis could not be completed. Please start it again.";
          setSingleAnalysisError(errMsg);
          setIsRecoveringJob(false);
          setIsSingleAnalyzing(false);
          setIsProcessingStalled(false);
          setOrganizedFiles(prev => prev.map(f =>
            f.id === matchedFile?.id && f.analysisId === activeJobId
              ? { ...f, analysisStatus: "failed", analysisError: errMsg }
              : f
          ));
        }
        if (!cancelled) clearActiveJob();
      })
      .catch((err: any) => {
        if (cancelled || err?.code === "CANCELLED") return;
        setAnalyzerState("ERROR");
        setSingleAnalysisErrorCode(err?.code || null);
        const errMsg = err?.message || "We couldn't check on your analysis. Your document is safe.";
        setSingleAnalysisError(errMsg);
        setIsRecoveringJob(false);
        setIsSingleAnalyzing(false);
        setIsProcessingStalled(false);
        setOrganizedFiles(prev => prev.map(f =>
          f.analysisId === activeJobId
            ? { ...f, analysisStatus: "failed", analysisError: errMsg }
            : f
        ));
        // A sign-in problem keeps the saved job, so polling can resume it once the parent signs in again.
        if (!keepsSavedJobAfterError(err?.code)) clearActiveJob();
      })
      .finally(() => {
        release();
        if (!cancelled) {
          setIsRecoveringJob(false);
          setIsSingleAnalyzing(false);
          setIsProcessingStalled(false);
        }
      });
    return () => {
      cancelled = true;
      release();
    };
  }, [activeJobId, jobResumeAttempt, setSelectedReport, applyJobProgress]);

  // Server-authoritative credit ledger balance
  const [creditBalance, setCreditBalance] = useState<CreditBalanceInfo | null>(null);

  const fetchCreditBalance = React.useCallback(async () => {
    try {
      const res = await apiFetch("/api/analyzer-usage");
      if (res.ok) {
        const data = await res.json();
        setCreditBalance(normalizeCreditBalance(data));
      }
    } catch (e) {
      console.warn("Failed to fetch analyzer credit balance:", e);
    }
  }, []);

  useEffect(() => {
    fetchCreditBalance();
  }, [fetchCreditBalance]);

  // Deep Scan states
  const [isDeepScanning, setIsDeepScanning] = useState<boolean>(false);
  const deepScanInFlightRef = useRef(false);
  const deepScanMountedRef = useRef(false);
  useEffect(() => {
    deepScanMountedRef.current = true;
    return () => { deepScanMountedRef.current = false; };
  }, []);
  const [deepScanFileId, setDeepScanFileId] = useState<string | null>(null);
  const [deepScanError, setDeepScanError] = useState<string | null>(null);
  const [deepScanProgress, setDeepScanProgress] = useState<{ stage: string; percent: number; message: string }>({
    stage: "started",
    percent: 35,
    message: "Initializing Forensic In-Depth scan...",
  });
  const [deepScanReports, setDeepScanReports] = useState<{ [fileId: string]: any }>(() => {
    try {
      const saved = localStorage.getItem(getUserKey("OPA_DEEPSCAN_REPORTS") || "OPA_DEEPSCAN_REPORTS");
      return saved ? JSON.parse(saved) : {};
    } catch {
      return {};
    }
  });

  // Preserve the original Quick Review before Deep Scan augments the active report.
  const [quickReviewSnapshots, setQuickReviewSnapshots] = useState<{ [fileId: string]: any }>(() => {
    try { return JSON.parse(localStorage.getItem(getUserKey("OPA_QUICK_REVIEW_SNAPSHOTS") || "OPA_QUICK_REVIEW_SNAPSHOTS") || "{}"); }
    catch { return {}; }
  });

  // Independent report mode selection
  const [activeReportMode, setActiveReportMode] = useState<"quick" | "deep">("quick");

  // Helper to reliably detect whether any report is a Forensic In-Depth report
  const isReportForensic = (rep: any): boolean => {
    if (!rep || typeof rep !== "object") return false;
    return rep.modelMetadata?.mode === "full" ||
      rep._metadata?.analysisMode === "full" ||
      rep.mode === "full" ||
      Boolean(rep.forensicVerification) ||
      (Array.isArray(rep.proceduralTimelineViolations) && rep.proceduralTimelineViolations.length > 0) ||
      Boolean(rep.omissions);
  };



  const selectFileAndAlignMode = React.useCallback((fileId: string, fileReport?: any) => {
    setSelectedFileId(fileId);
    setSelectedReport(fileReport || null);
    const hasDeep = Boolean(deepScanReports[fileId] || isReportForensic(fileReport));
    const hasQuick = Boolean(quickReviewSnapshots[fileId] || (fileReport && !isReportForensic(fileReport)));
    if (hasDeep && !hasQuick) {
      setActiveReportMode("deep");
    } else if (hasQuick && !hasDeep) {
      setActiveReportMode("quick");
    }
  }, [deepScanReports, quickReviewSnapshots, setSelectedReport]);

  const deepScanJobKey = (fileId: string) => {
    const key = getUserKey("OPA_DEEP_SCAN_JOB");
    return key ? `${key}:${fileId}` : null;
  };
  const hasSavedDeepScanJob = (fileId: string) => {
    try {
      const key = deepScanJobKey(fileId);
      return Boolean(key && localStorage.getItem(key));
    } catch {
      return false;
    }
  };

  const triggerDeepScan = async (file: OrganizedFile, checkExistingOnly: boolean) => {
    if (deepScanInFlightRef.current || deepScanReports[file.id] || isReportForensic(file.analysisReport)) return;
    const workspaceTarget = captureAnalysisWorkspaceTarget();
    deepScanInFlightRef.current = true;
    setIsDeepScanning(true);
    setDeepScanFileId(file.id);
    setDeepScanError(null);

    try {
      const jobKey = deepScanJobKey(file.id);
      const reportKey = getUserKey("OPA_DEEPSCAN_REPORTS");
      if (!jobKey || !reportKey) throw new Error("Sign in to run or check a Deep Scan.");
      const isCancelled = () => !deepScanMountedRef.current || deepScanJobKey(file.id) !== jobKey;
      let scanId = localStorage.getItem(jobKey);
      let documentTextToScan = file.content;
      const onStage = (stage: string, percent: number, message: string) => setDeepScanProgress({ stage, percent, message });
      const preserveQuickReview = () => {
        if (!file.analysisReport || quickReviewSnapshots[file.id]) return;
        const snapshots = { ...quickReviewSnapshots, [file.id]: file.analysisReport };
        setQuickReviewSnapshots(snapshots);
        try {
          localStorage.setItem(getUserKey("OPA_QUICK_REVIEW_SNAPSHOTS") || "OPA_QUICK_REVIEW_SNAPSHOTS", JSON.stringify(snapshots));
        } catch (error) { console.warn("Unable to persist Quick Review snapshot", error); }
      };
      const showReport = (report: AnalysisReport, savedFiles?: OrganizedFile[]) => {
        setDeepScanReports(prev => ({ ...prev, [file.id]: report }));
        setActiveReportMode("deep");
        setSelectedReport(report);
        setOrganizedFiles(prev => (savedFiles ?? prev).map(f => f.id === file.id ? { ...f, analysisReport: report } : f));
      };
      const readSavedReports = () => JSON.parse(localStorage.getItem(reportKey) || "{}");
      const reuseSavedReport = () => {
        const report = readSavedReports()?.[file.id];
        if (!report) return false;
        const progressKey = getUserKey("OPA_DOC_ANALYZER_PROGRESS");
        const savedFiles = progressKey && JSON.parse(localStorage.getItem(progressKey) || "null")?.organizedFiles;
        preserveQuickReview();
        showReport(report, Array.isArray(savedFiles) ? savedFiles : undefined);
        return true;
      };
      if (reuseSavedReport()) return;
      if (checkExistingOnly && !scanId) {
        throw new Error("There is no longer a saved scan to check.");
      }
      const forgetFailedScan = () => {
        if (localStorage.getItem(jobKey) === scanId) localStorage.removeItem(jobKey);
        if (scanId && workspaceTarget) forgetAnalysisRecoveryTarget(workspaceTarget.owner, scanId);
      };
      const followScan = async (jobId: string) => {
        const outcome = await pollAnalysisJob(jobId, {
          fetcher: apiFetch,
          isCancelled,
          onProgress: job => {
            if (!isCancelled()) onStage(job.currentStage || job.status, job.percent ?? 35, job.message || "Checking existing Deep Scan...");
          },
        });
        if (isCancelled()) return;
        if (outcome.status === "completed") return outcome.report;
        forgetFailedScan();
        throw new Error(outcome.error.message);
      };

      if (!scanId) {
        if (!documentTextToScan?.trim()) throw new Error("This file has no extracted text to scan yet.");
        const isRawBase64 = file.mimeType !== "text/plain" &&
          (documentTextToScan.startsWith("JVBER") || /^[A-Za-z0-9+/=]{100,}/.test(documentTextToScan.slice(0, 100)));
        if (isRawBase64) {
          onStage("extracting", 20, "Extracting document text & verifying structure...");
          const extractResponse = await apiFetch("/api/extract-text", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ fileData: { base64: file.content, mimeType: file.mimeType, fileName: file.name } }),
          });
          const extractResult = await safeReadJson(extractResponse);
          if (isCancelled()) return;
          if (!extractResponse.ok) {
            throw new Error(extractResult.error || `Text extraction failed (${extractResponse.status})`);
          }
          requireCompleteExtraction(extractResult);
          if (!extractResult.extractedText) throw new Error("No readable text could be extracted from this document.");
          documentTextToScan = extractResult.extractedText;
          setOrganizedFiles(prev => prev.map(f => f.id === file.id
            ? { ...f, sourcePages: extractResult.pages, originalContent: f.originalContent ?? f.content, content: extractResult.extractedText } : f));
          scanId = localStorage.getItem(jobKey);
          if (reuseSavedReport()) return;
        }
      }

      preserveQuickReview();

      let data: any;
      if (scanId) {
        onStage("started", 35, "Checking existing Deep Scan...");
        data = await followScan(scanId);
      } else {
        onStage("started", 35, "Starting Forensic In-Depth statutory scan...");
        const storedSessionToken = localStorage.getItem(getUserKey("ps_session_token") || "ps_session_token") || undefined;
        scanId = newAnalysisJobId();
        if (workspaceTarget) saveAnalysisRecoveryTarget({
          ...workspaceTarget, jobId: scanId, fileId: file.id, mode: "deep", documentId: verifiedDocumentKey(documentTextToScan),
          localDocumentId: saveUploadedToWorkspace(workspaceTarget, file),
        });
        localStorage.setItem(jobKey, scanId);
        const response = await apiFetch("/api/deep-scan", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Accept": "text/event-stream, application/json",
            "X-Analysis-Id": scanId,
          },
          body: JSON.stringify({
            documentText: documentTextToScan,
            documentName: file.name,
            category: file.category,
            model: claudeModel,
            mode: "full",
            stream: true,
            analysisId: scanId,
            sessionId: storedSessionToken,
            // Gives the deep scan the first-pass report already run for this file, so it can
            // dig into what that pass missed instead of re-finding the same red flags.
            priorAnalysis: file.analysisReport || null,
          }),
        });
        if (isCancelled()) return;
        if (response.status === 202) {
          data = await followScan(scanId);
        } else {
          try {
            data = await readAnalysisResponse(response, { onStage }, { isCancelled, fetcher: apiFetch });
          } catch (error) {
            if (error instanceof ApiResponseError && (error.code === "ANALYSIS_IN_PROGRESS" || error.code === "ANALYSIS_ALREADY_COMPLETED")) {
              data = await followScan(scanId);
            } else {
              if (!response.ok && error instanceof ApiResponseError && (
                (error.status === 401 && error.code === "SIGN_IN_REQUIRED") ||
                (error.status === 429 && error.code === "RATE_LIMITED") ||
                (error.status >= 400 && error.status < 500 &&
                  ["INVALID_REQUEST", "INVALID_ANALYSIS_MODE", "DOCUMENT_UNEXTRACTED", "UPGRADE_REQUIRED", "CREDIT_LIMIT_REACHED", "SESSION_INVALID"].includes(error.code ?? ""))
              )) {
                forgetFailedScan();
              }
              throw error;
            }
          }
        }
      }
      if (isCancelled()) return;
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("The Deep Scan response didn't include a report.");
      const report = { ...data, timestamp: new Date().toLocaleDateString() };
      if (!report.complianceMatrix) {
        try {
          report.complianceMatrix = buildComplianceMatrixFromReport(
            {
              documentType: report.documentType,
              executiveSummary: report.fileSummary,
              statutoryFindings: (report.redFlags || []).map((rf: any) => ({
                title: rf.category,
                statute: rf.legalReference,
                description: rf.explanation,
                severity: rf.severity,
                evidenceQuotes: rf.phraseDetected ? [rf.phraseDetected] : [],
              })),
              contradictions: (report.contradictions || []).map((c: any) => ({
                claim: c.statementA || c.description,
                counterEvidence: c.statementB || c.counterEvidence,
                significance: c.explanation || c.significance,
              })),
            },
            documentTextToScan
          );
        } catch (e) {
          console.warn("Unable to generate client fallback compliance matrix", e);
        }
      }

      // Case workspace: the Deep Scan reads the same extracted text; no model call; failures are queued.
      const savedTarget = scanId && workspaceTarget ? readAnalysisRecoveryTarget(workspaceTarget.owner, scanId) : null;
      await saveCompletedToWorkspace(savedTarget ?? workspaceTarget, "deep", report, documentTextToScan, file, savedTarget?.localDocumentId);
      if (isCancelled()) return;
      try {
        localStorage.setItem(reportKey, JSON.stringify({ ...readSavedReports(), [file.id]: report }));
        forgetFailedScan();
      } catch (err) {
        console.warn("Unable to persist Deep Scan report", err);
      }
      showReport(report);
    } catch (err: any) {
      if (!deepScanMountedRef.current) return;
      console.error("[deep scan] request failed:", err);
      setDeepScanError(hasSavedDeepScanJob(file.id)
        ? "We couldn't confirm whether the Deep Scan finished. Check the existing scan; don't start another."
        : err.message || "Failed to run the Deep Scan.");
    } finally {
      deepScanInFlightRef.current = false;
      if (deepScanMountedRef.current) {
        setIsDeepScanning(false);
        setDeepScanFileId(null);
        fetchCreditBalance();
      }
    }
  };

  // Active Legislative Citation side-by-side modal/drawer states
  const [activeLegislativeCitation, setActiveLegislativeCitation] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<boolean>(false);

  const openLegislativeReference = (citation: string) => {
    setActiveLegislativeCitation(citation);
  };

  // Search & Spot visual highlight state for parent users
  const [searchQuery, setSearchQuery] = useState<string>("");

  const [confirmModal, setConfirmModal] = useState<{
    message: string;
    description?: string;
    onConfirm: () => void;
  } | null>(null);

  // Highlights matching query words in the plaintext viewer
  const getHighlightedText = (text: string, highlight: string) => {
    if (!highlight || !highlight.trim() || !text) {
      return text;
    }
    // Clean highlight query from quotes, braces or excessive spacing the AI might include
    const cleanHighlight = highlight.replace(/^["'\s]+|["'\s]+$/g, "").trim();
    if (cleanHighlight.length < 2) return text;

    try {
      // Split on highlight term, case-insensitive
      const escapedQuery = cleanHighlight.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      const parts = text.split(new RegExp(`(${escapedQuery})`, 'gi'));
      return (
        <>
          {parts.map((part, i) => 
            part.toLowerCase() === cleanHighlight.toLowerCase() ? (
              <mark key={i} className="bg-amber-200 text-slate-900 font-bold px-0.5 rounded shadow-xs border border-amber-300 animate-pulse">
                {part}
              </mark>
            ) : (
              part
            )
          )}
        </>
      );
    } catch (e) {
      return text;
    }
  };

  // Saved Briefs State
  const [savedBriefs, setSavedBriefs] = useState<SavedBrief[]>(() => {
    return parsedProg?.savedBriefs || [];
  });

  // Sub-navigation: Organizer vs RAG Chat vs Saved Briefs
  const [activeTab, setActiveTab] = useState<"organizer" | "rag-chat" | "saved-briefs">(() => {
    return parsedProg?.activeTab || "organizer";
  });

  /**
   * Clears the analysis on screen and any stale progress so a new analysis starts clean. Documents, saved reports and
   * the server's job records are not touched. A running server job is not cancelled: this page only stops following it,
   * and reopening the page recovers its result.
   */
  const startNewAnalysis = () => {
    stopWaitingRef.current = true;
    setIsSingleAnalyzing(false);
    setIsBulkAnalyzing(false);
    setAnalyzerState("IDLE");
    setStreamingProgress({ stage: "", percent: 0, message: "" });
    setSingleAnalysisError("");
    setSingleAnalysisErrorCode("");
    setSelectedReport(null);
    setSaveStatus(null);
  };

  // Save progress explicitly or display auto-save triggers safely
  const saveProgress = () => {
    try {
      const stateToSave = {
        organizedFiles,
        selectedFileId,
        activeFolder,
        ragChatMessages,
        selectedReport,
        activeTab,
        savedBriefs
      };
      localStorage.setItem(getUserKey("OPA_DOC_ANALYZER_PROGRESS") || "OPA_DOC_ANALYZER_PROGRESS", JSON.stringify(stateToSave));
      const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      setSaveStatus(`Saved at ${timeStr}`);
      setTimeout(() => setSaveStatus(null), 3000);
    } catch (e) {
      console.error("Failed to manually save Document Analyzer state to localStorage:", e);
      setSaveStatus("Limit Exceeded");
    }
  };


  const exportSummaryLog = () => {
    try {
      const generatedAt = new Date().toLocaleString("en-US");
      // A redacted copy keeps no file names, chat text or free text from the reports.
      const redacting = redactionEnabled;
      let reportText = "";

      reportText += "================================================================================\n";
      reportText += "               ONTARIO CYFSA FAMILY DEFENSE CASE FILE SUMMARY REPORT\n";
      reportText += "================================================================================\n\n";
      
      reportText += `Date Generated : ${generatedAt}\n`;
      reportText += `Total Files    : ${organizedFiles.length}\n`;
      reportText += `Analyzed Files : ${organizedFiles.filter(f => f.analysisReport).length}\n`;
      reportText += `Chat History   : ${ragChatMessages.length} message(s)\n\n`;
      
      if (redacting) reportText += REDACTED_COPY_NOTICE + "\n\n";
      reportText += "Disclaimer: This report is for educational purposes only under the Ontario Child,\n";
      reportText += "Youth and Family Services Act (CYFSA), 2017, and does not constitute formal legal\n";
      reportText += "advice. Please consult with a licensed Ontario family defense lawyer.\n\n";
      
      reportText += "================================================================================\n";
      reportText += "SECTION 1: DOCUMENT AUDITS & CASE CABINET FILE LEDGER\n";
      reportText += "================================================================================\n\n";

      if (organizedFiles.length === 0) {
        reportText += "No files are currently uploaded in the Case Cabinet.\n\n";
      } else {
        // Sort files chronologically by upload date
        const sortedFiles = [...organizedFiles].sort((a, b) => {
          const dateA = new Date(a.uploadedAt).getTime() || 0;
          const dateB = new Date(b.uploadedAt).getTime() || 0;
          return dateA - dateB;
        });

        sortedFiles.forEach((file, index) => {
          reportText += `[FILE ${index + 1}/${sortedFiles.length}] -----------------------------------------------------\n`;
          reportText += `File Name       : ${redacting ? `Document ${index + 1}` : file.name}\n`;
          reportText += `Category        : ${file.category}\n`;
          reportText += `Uploaded At     : ${redacting ? "[date removed from redacted copy]" : file.uploadedAt}\n`;
          reportText += `Size            : ${(file.size / 1024).toFixed(1)} KB\n`;
          reportText += `Mime Type       : ${file.mimeType}\n`;
          reportText += `Analysis Status : ${file.analysisStatus.toUpperCase()}\n\n`;

          if (file.analysisReport) {
            const report = redacting ? redactForExport(file.analysisReport) : file.analysisReport;
            reportText += `>>> ANALYSIS AUDIT REPORT: ${redacting ? "Analysis report" : report.documentTitle || file.name}\n`;
            reportText += `Document Type : ${report.documentType || "N/A"}\n`;
            reportText += `Completeness / Reliability Score: ${report.completenessScore}/100\n\n`;

            // Red Flags
            reportText += `  * RED FLAGS IDENTIFIED (${report.redFlags?.length || 0}):\n`;
            if (report.redFlags && report.redFlags.length > 0) {
              report.redFlags.forEach((rf, rIdx) => {
                reportText += `    [Red Flag ${rIdx + 1}] Severity: ${rf.severity} | Category: ${rf.category}\n`;
                reportText += `      Phrase Detected : "${rf.phraseDetected}"\n`;
                reportText += `      Explanation     : ${rf.explanation}\n`;
                reportText += `      Legal Reference : ${rf.legalReference}\n`;
                if (rf.locationInDocument) {
                  reportText += `      Location        : ${rf.locationInDocument}\n`;
                }
                if (rf.parentActionStep) {
                  reportText += `      Parent Action   : ${rf.parentActionStep}\n`;
                }
                reportText += `\n`;
              });
            } else {
              reportText += `    No severe red flags or evidentiary flaws active.\n\n`;
            }

            // Thresholds
            reportText += `  * CYFSA STATUTORY THRESHOLD CHECKPOINTS:\n`;
            if (report.thresholdAnalysis && report.thresholdAnalysis.length > 0) {
              report.thresholdAnalysis.forEach((th) => {
                reportText += `    - ${th.thresholdChecked}\n`;
                reportText += `      Analyzer preliminary read (not a legal finding): ${th.isMet}\n`;
                reportText += `      Citation    : ${th.primarySourceLaw}\n`;
                reportText += `      Reasoning   : ${th.reasoning}\n\n`;
              });
            } else {
              reportText += `    No statutory thresholds recorded.\n\n`;
            }

            // Timeline Violations
            reportText += `  * PROCEDURAL & TIMELINE VIOLATIONS:\n`;
            if (report.proceduralTimelineViolations && report.proceduralTimelineViolations.length > 0) {
              report.proceduralTimelineViolations.forEach((viol, vIdx) => {
                reportText += `    [Violation ${vIdx + 1}] Rule: ${viol.timelineRule}\n`;
                reportText += `      Assertion : ${viol.documentAssertion}\n`;
                reportText += `      Evaluation: ${viol.evaluation}\n`;
                reportText += `      Citation  : ${viol.citation}\n`;
                if (viol.locationInDocument) {
                  reportText += `      Location  : ${viol.locationInDocument}\n`;
                }
                if (viol.parentActionStep) {
                  reportText += `      Action    : ${viol.parentActionStep}\n`;
                }
                reportText += `\n`;
              });
            } else {
              reportText += `    No procedural timeline violations recorded.\n\n`;
            }

            // Charter & Human Rights
            if (report.charterAndHumanRightsIssues && report.charterAndHumanRightsIssues.length > 0) {
              reportText += `  * CHARTER & HUMAN RIGHTS AUDIT ISSUES:\n`;
              report.charterAndHumanRightsIssues.forEach((issue) => {
                reportText += `    - ${issue}\n`;
              });
              reportText += `\n`;
            }

            // Missing Elements
            if (report.whatIsMissing && report.whatIsMissing.length > 0) {
              reportText += `  * MISSING EVIDENCE / CRITICAL OMISSIONS IN DOCUMENT:\n`;
              report.whatIsMissing.forEach((item) => {
                reportText += `    - ${item}\n`;
              });
              reportText += `\n`;
            }

            // Action Items
            if (report.whatToVerify && report.whatToVerify.length > 0) {
              reportText += `  * PARENT EVIDENCE VERIFICATION CHECKLIST:\n`;
              report.whatToVerify.forEach((item) => {
                reportText += `    - ${item}\n`;
              });
              reportText += `\n`;
            }

            if (report.whatToAskALawyer && report.whatToAskALawyer.length > 0) {
              reportText += `  * STRATEGIC QUESTIONS FOR YOUR ONTARIO COUNSEL:\n`;
              report.whatToAskALawyer.forEach((item) => {
                reportText += `    - ${item}\n`;
              });
              reportText += `\n`;
            }
          } else {
            reportText += `>>> This file has not been analyzed or is waiting for deep scan.\n\n`;
          }
        });
      }

      reportText += "================================================================================\n";
      reportText += "SECTION 2: CHRONOLOGICAL CASE ASSISTANT CHAT LOGS\n";
      reportText += "================================================================================\n\n";

      if (redacting) {
        reportText += "Consultation messages are not included in a redacted copy.\n\n";
      } else if (ragChatMessages.length === 0) {
        reportText += "No chat session messages have been recorded yet.\n\n";
      } else {
        ragChatMessages.forEach((msg, index) => {
          const author = msg.sender === "user" ? "PARENT / USER" : "CASE ASSISTANT (AI)";
          reportText += `[Message ${index + 1}/${ragChatMessages.length}] Timestamp: ${msg.timestamp} | Sender: ${author}\n`;
          reportText += `--------------------------------------------------------------------------------\n`;
          reportText += `${msg.text}\n`;
          
          if (msg.citations && msg.citations.length > 0) {
            reportText += `\nCitations:\n`;
            msg.citations.forEach((cit) => {
              reportText += `  * File: "${cit.name}" [Category: ${cit.category}] | Match Score: ${cit.score}\n`;
            });
          }
          reportText += `--------------------------------------------------------------------------------\n\n`;
        });
      }

      reportText += "================================================================================\n";
      reportText += "                     END OF INTEGRATED EVIDENCE CASE AUDIT LOG\n";
      reportText += "================================================================================\n";

      const blob = new Blob([reportText], { type: "text/plain;charset=utf-8" });
      const element = document.createElement("a");
      element.href = URL.createObjectURL(blob);
      element.download = `CYFSA_Ontario_Case_Audit_Summary_Log_${new Date().toISOString().slice(0, 10)}.txt`;
      document.body.appendChild(element);
      element.click();
      document.body.removeChild(element);

    } catch (e) {
      console.error("Failed to export summary chronological text report:", e);
      alert("Failed to export chronological text report. Please check if file permissions are set correctly.");
    }
  };

  // Auto-save whenever structural state changes
  useEffect(() => {
    try {
      const stateToSave = {
        organizedFiles,
        selectedFileId,
        activeFolder,
        ragChatMessages,
        selectedReport,
        activeTab,
        savedBriefs
      };
      localStorage.setItem(getUserKey("OPA_DOC_ANALYZER_PROGRESS") || "OPA_DOC_ANALYZER_PROGRESS", JSON.stringify(stateToSave));
      // Dispatch a custom event to notify the floating parent chatbot
      window.dispatchEvent(new CustomEvent("opa-doc-analyzer-progress-updated"));
    } catch (e) {
      console.warn("Storage quota warning for auto-save:", e);
    }
  }, [organizedFiles, selectedFileId, activeFolder, ragChatMessages, selectedReport, activeTab, savedBriefs]);

  // Voice recording & AI transcription states
  const [isRecording, setIsRecording] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [recognitionInstance, setRecognitionInstance] = useState<any>(null);

  // MediaRecorder refs for high-fidelity audio meetings
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<any>(null);
  const [recordingTime, setRecordingTime] = useState<number>(0);

  // Legal Terminology Glossary collapsible states
  const [isGlossaryOpen, setIsGlossaryOpen] = useState(false);
  const [expandedTerm, setExpandedTerm] = useState<string | null>(null);
  const [glossarySearch, setGlossarySearch] = useState("");

  const startRecording = async () => {
    setVoiceError(null);
    setTranscript("");
    setRecordingTime(0);
    audioChunksRef.current = [];

    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("Microphone input is not supported by your current browser configuration.");
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      
      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;

      mediaRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = async () => {
        const audioBlob = new Blob(audioChunksRef.current, { type: "audio/webm" });
        stream.getTracks().forEach(track => track.stop()); // release mic
        await handleAudioMeetingUpload(audioBlob);
      };

      // Also start SpeechRecognition for live preview if supported
      const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (SpeechRecognition) {
        const recognition = new SpeechRecognition();
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = "en-CA";

        recognition.onresult = (event: any) => {
          let interimTrans = "";
          let finalTrans = "";
          for (let i = event.resultIndex; i < event.results.length; ++i) {
            if (event.results[i].isFinal) {
              finalTrans += event.results[i][0].transcript;
            } else {
              interimTrans += event.results[i][0].transcript;
            }
          }
          setTranscript(prev => finalTrans || interimTrans || prev);
        };

        recognition.onerror = (e: any) => {
          console.warn("Speech recognition preview error:", e);
        };

        recognition.start();
        setRecognitionInstance(recognition);
      }

      mediaRecorder.start();
      setIsRecording(true);

      timerRef.current = setInterval(() => {
        setRecordingTime(prev => prev + 1);
      }, 1000);

    } catch (err: any) {
      console.error("Microphone permission denied or error:", err);
      setVoiceError(err.message || "Microphone permission denied. Please allow microphone access in your browser to record meeting audio.");
      setIsRecording(false);
    }
  };

  const stopRecording = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }

    if (recognitionInstance) {
      try {
        recognitionInstance.stop();
      } catch (e) {
        console.warn(e);
      }
      setRecognitionInstance(null);
    }

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.stop();
    }
    
    setIsRecording(false);
  };

  const handleAudioMeetingUpload = async (blob: Blob) => {
    setIsTranscribing(true);
    setVoiceError(null);
    try {
      const audioBase64 = await new Promise<string>((resolve) => {
        const fileReader = new FileReader();
        fileReader.onload = () => {
          const raw = fileReader.result as string;
          resolve(raw.split(",")[1] || ""); // Base64 chunk
        };
        fileReader.readAsDataURL(blob);
      });

      const response = await apiFetch("/api/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audioData: audioBase64,
          mimeType: blob.type || "audio/webm",
          fileName: `Meeting_Recording_${new Date().toLocaleDateString("en-CA")}.webm`
        })
      });

      const data = await safeReadJson(response);
      const generatedName = data.fileName || `Meeting_Transcript_${Date.now()}.pdf`;

      const newFile: OrganizedFile = {
        id: "custom-file-recording-" + Date.now(),
        name: generatedName,
        size: blob.size,
        mimeType: "application/pdf", // Stored in PDF format!
        category: "Evidence & Loggers",
        uploadedAt: new Date().toLocaleDateString("en-US", { month: '2-digit', day: '2-digit', year: 'numeric' }),
        content: data.transcribedText,
        analysisStatus: "pending"
      };

      const chunkedFiles = chunkFilesForAnalysis([newFile]);
      setOrganizedFiles(prev => {
        const list = [...prev, ...chunkedFiles];
        setSelectedFileId(chunkedFiles[0].id);
        setSelectedReport(null);
        return list;
      });

      setTranscript("");
      setActiveTab("organizer");
      setActiveFolder("Evidence & Loggers");

      // Auto-schedule bulk analysis right after to maximize responsiveness
      setTimeout(() => {
        runParallelBulkAnalysis(chunkedFiles);
      }, 400);

    } catch (err: any) {
      console.error("Transcription upload error:", err);
      setVoiceError(err.message || "Failed to process audio recording transcription.");
    } finally {
      setIsTranscribing(false);
    }
  };

  // Turn voice or typed transcript narrative into a certified PDF transcript in the Case Cabinet
  const handleSaveSpeechTranscript = async () => {
    if (!transcript.trim()) {
      setVoiceError("Please record speech or type/edit a narrative description first.");
      return;
    }

    setIsTranscribing(true);
    setVoiceError(null);

    try {
      const response = await apiFetch("/api/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ narrativeText: transcript })
      });

      const data = await safeReadJson(response);
      const generatedName = data.fileName || `Transcript_Audio_${Date.now()}.pdf`;

      const newFile: OrganizedFile = {
        id: "custom-file-" + Date.now() + "-" + Math.floor(Math.random() * 100000),
        name: generatedName,
        size: data.transcribedText.length,
        mimeType: "application/pdf", // Stored in PDF format!
        category: "Evidence & Loggers",
        uploadedAt: new Date().toLocaleDateString("en-US", { month: '2-digit', day: '2-digit', year: 'numeric' }),
        content: data.transcribedText,
        analysisStatus: "pending"
      };

      const chunkedFiles = chunkFilesForAnalysis([newFile]);
      setOrganizedFiles(prev => {
        const list = [...prev, ...chunkedFiles];
        setSelectedFileId(chunkedFiles[0].id);
        setSelectedReport(null);
        return list;
      });

      setTranscript("");
      setActiveTab("organizer");
      setActiveFolder("Evidence & Loggers");

      // Auto-schedule bulk analysis right after to maximize responsiveness
      setTimeout(() => {
        runParallelBulkAnalysis(chunkedFiles);
      }, 400);

    } catch (err: any) {
      console.error("Error saving transcription:", err);
      setVoiceError(err.message || "Failed to route narrative transcription to analysis backend.");
    } finally {
      setIsTranscribing(false);
    }
  };

  // File drag-and-drop / manual input refs
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chatBottomRef = useRef<HTMLDivElement>(null);

  // Preloaded Demo Reports
  const PRELOADED_REPORTS: Record<string, AnalysisReport> = {};

  const getDemoFiles = (): OrganizedFile[] => {
    return [];
  };

  useEffect(() => {
    const saved = localStorage.getItem(getUserKey("OPA_DOC_ANALYZER_PROGRESS") || "OPA_DOC_ANALYZER_PROGRESS");
    if (!saved) {
      setOrganizedFiles([]);
      setSelectedFileId(null);
      setSelectedReport(null);
    }
  }, []);

  // Sync scroll on chat
  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [ragChatMessages]);

    // Build the Cross-Document Timeline from the chronology the Basic Review and Deep Scan
  // analyzers already stored for each document. This is deterministic: no model call, so
  // completing an analysis or opening the workspace never spends AI credit. Auto-generated
  // rows are tagged and replaced on each run; any row the parent added or edited by hand
  // (untagged) is left alone. The paid /api/case-timeline route is only used by the manual
  // timeline control, never from here.
  const autoBuildCaseTimeline = (currentOrganizedFiles: OrganizedFile[]) => {
    try {
      const aggregated = aggregateCaseTimeline(
        currentOrganizedFiles.map(f => ({ name: f.name, analysisReport: f.analysisReport }))
      );

      let currentTemplatesProgress: any = {};
      const saved = localStorage.getItem(getUserKey("OPA_TEMPLATES_PROGRESS") || "OPA_TEMPLATES_PROGRESS");
      if (saved) currentTemplatesProgress = JSON.parse(saved);

      // Keep any hand-added/hand-edited rows (never tagged autoGenerated); replace only the
      // previously auto-generated set with the freshly computed one.
      const handAddedItems = (currentTemplatesProgress.timelineItems || []).filter((t: any) => !t.autoGenerated);

      const updatedTemplatesState = {
        ...currentTemplatesProgress,
        timelineItems: [...aggregated.timelineItems, ...handAddedItems],
        caseTimelineConflicts: aggregated.conflicts,
        // The analyzers do not produce "promised but never followed up" items; that list came only
        // from the paid endpoint and is cleared here rather than kept stale.
        caseTimelineOpenItems: [],
      };

      localStorage.setItem(getUserKey("OPA_TEMPLATES_PROGRESS") || "OPA_TEMPLATES_PROGRESS", JSON.stringify(updatedTemplatesState));
    } catch (e) {
      console.error("Auto-build case timeline failed (non-blocking)", e);
    }
  };

  // Rebuild the timeline from the current document list whenever a report arrives. Building it inside the
  // analysis handler used the list captured when that analysis started, so a document that finished while
  // another was running was dropped from the timeline. Reading the state here always sees every report.
  useEffect(() => {
    if (!organizedFiles.some(f => f.analysisReport)) return;
    autoBuildCaseTimeline(organizedFiles);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the reports drive the timeline
  }, [organizedFiles]);

  // Auto-Upload to Templates and Build Lawyers Draft Highlights
  const autoUploadToTemplates = (report: AnalysisReport, documentName: string, sourceId: string) => {
    try {
      let currentTemplatesProgress: any = {};
      const saved = localStorage.getItem(getUserKey("OPA_TEMPLATES_PROGRESS") || "OPA_TEMPLATES_PROGRESS");
      if (saved) {
        currentTemplatesProgress = JSON.parse(saved);
      }

      const importedDocuments: string[] = currentTemplatesProgress.importedAnalysisDocuments || [];
      // A retry for the same upload must not add duplicate facts to the templates.
      if (importedDocuments.includes(sourceId)) return;
      
      const meta = report.metadata || {};

      // 1. Append to Form 33B Answer/Reply State
      const existingForm33b = currentTemplatesProgress.form33b || { disagreedFacts: [] };
      const mappedDisagreedFacts = (report.redFlags || []).map((flag: any, idx: number) => ({
        id: "df-auto-" + Date.now() + "-" + idx,
        societyStatement: `[From Audited Document: ${documentName}] "${flag.phraseDetected}"`,
        parentResponse: `This allegation is disputed. Correct context: ${flag.explanation}`,
        supportingEvidence: flag.verifyRequirement || "Witnesses and school/medical logs.",
        // Added: kept separate from supportingEvidence so the UI can show the actual citation
        // as its own labeled flag next to the reply, instead of it being buried inside a
        // free-text evidence field.
        legalReference: flag.legalReference || "⚠️ Statute citation unverified — confirm exact section with counsel before relying on this."
      }));

      // 2. Append to Affidavit State
      const existingAffidavit = currentTemplatesProgress.affidavit || { factualEvents: [] };
      const mappedFactualEvents = (report.proceduralTimelineViolations || []).map((violation: any, idx: number) => ({
        id: "fe-auto-" + Date.now() + "-" + idx,
        date: new Date().toISOString().slice(0, 10),
        description: `${violation.timelineRule}: The document asserts "${violation.documentAssertion}". Evaluation: ${violation.evaluation}`,
        category: "Court Filings",
        supportingExhibits: violation.citation || "Official Audit Logs"
      }));

      // 3. Build Highlights for Lawyer's Draft (prepSheet)
      const existingPrepSheet = currentTemplatesProgress.prepSheet || {
        topThreePriorities: ["", "", ""],
        mainEducationalGoals: ""
      };
        
      const priorities = [...(existingPrepSheet.topThreePriorities || ["", "", ""])];
      const newPriorities = (report.redFlags || []).slice(0, 3).map((f: any) => `Address hearsay/issue: ${f.phraseDetected}`);
      for (let i = 0; i < 3; i++) {
        if (!priorities[i] && newPriorities[i]) priorities[i] = newPriorities[i];
      }

      // BUG FIX (flagged in audit): this used to overwrite caseNumber with whatever document
      // was most recently analyzed, and unconditionally append that document's flags onto a
      // running disagreedFacts/factualEvents array — with no check that the new document
      // even belongs to the same court file. In practice this silently merged evidence from
      // unrelated proceedings (different file numbers, different children, different CAS
      // agencies, sometimes years apart) into a single Answer/Affidavit under one case number.
      // Fix: tag every row with the source document's own file number, never blindly overwrite
      // an existing case number with a different one, and surface a hard warning the UI must
      // display instead of quietly proceeding when a mismatch is detected.
      const incomingFileNumber = (meta.fileNumber || "").trim();
      const existingCaseNumber = (existingForm33b.caseNumber || "").trim();
      const caseNumberMismatch = !!incomingFileNumber && !!existingCaseNumber && incomingFileNumber !== existingCaseNumber;

      const taggedDisagreedFacts = mappedDisagreedFacts.map((f: any) => ({ ...f, sourceFileNumber: incomingFileNumber || "UNKNOWN — verify before relying on this row" }));
      const taggedFactualEvents = mappedFactualEvents.map((f: any) => ({ ...f, sourceFileNumber: incomingFileNumber || "UNKNOWN — verify before relying on this row" }));

      const caseNumberWarnings: string[] = [...(currentTemplatesProgress.caseNumberWarnings || [])];
      if (caseNumberMismatch) {
        caseNumberWarnings.push(
          `"${documentName}" is tagged with file number "${incomingFileNumber}", which does not match the case number already on this Answer/Affidavit ("${existingCaseNumber}"). This document was NOT merged into the case number field — its flags were still added below, tagged with their own file number. Do not file this Answer until you've confirmed with the court/your lawyer whether these are the same proceeding.`
        );
      }

      const updatedTemplatesState = {
        ...currentTemplatesProgress,
        caseNumberWarnings,
        form33b: {
          ...currentTemplatesProgress.form33b,
          ...existingForm33b,
          // Never overwrite an existing case number with a different one — only set it the
          // first time it's empty. A mismatch is recorded above, not silently applied here.
          caseNumber: existingCaseNumber || incomingFileNumber || "",
          applicantName: meta.applicantName || existingForm33b.applicantName || "",
          respondentName: meta.respondentName || existingForm33b.respondentName || "",
          childNames: meta.childNames || existingForm33b.childNames || "",
          applicationDate: meta.hearingDate || existingForm33b.applicationDate || report.analysisDate || new Date().toISOString().slice(0, 10),
          disagreedFacts: [...(existingForm33b.disagreedFacts || []), ...taggedDisagreedFacts]
        },
        affidavit: {
          ...currentTemplatesProgress.affidavit,
          ...existingAffidavit,
          applicantName: meta.applicantName || existingAffidavit.applicantName || "",
          respondentName: meta.respondentName || existingAffidavit.respondentName || "",
          childNames: meta.childNames || existingAffidavit.childNames || "",
          authorName: meta.respondentName || existingAffidavit.authorName || "",
          factualEvents: [...(existingAffidavit.factualEvents || []), ...taggedFactualEvents]
        },
        planOfCare: {
          ...currentTemplatesProgress.planOfCare,
          childName: meta.childNames || currentTemplatesProgress.planOfCare?.childName || "",
        },
        prepSheet: {
          ...existingPrepSheet,
          mainEducationalGoals: existingPrepSheet.mainEducationalGoals 
              ? existingPrepSheet.mainEducationalGoals + `\n\n[Auto-Highlight from ${documentName}]: ${report.fileSummary || 'Review document for statutory thresholds.'}` 
              : `[Auto-Highlight from ${documentName}]: ${report.fileSummary || 'Review document for statutory thresholds.'}`,
          topThreePriorities: priorities
        },
        importedAnalysisDocuments: [...importedDocuments, sourceId]
      };

      localStorage.setItem(getUserKey("OPA_TEMPLATES_PROGRESS") || "OPA_TEMPLATES_PROGRESS", JSON.stringify(updatedTemplatesState));
    } catch (e) {
      console.error("Auto-upload to templates failed", e);
    }
  };

  // State-managed form handover to auto-populate template form fields directly from selected document analysis results
  const handleFormHandover = () => {
    if (!selectedReport) {
      alert("No active audit report is selected. Please select or analyze a document first.");
      return;
    }

    try {
      const activeSelectedFile = organizedFiles.find(f => f.id === selectedFileId);
      const documentName = activeSelectedFile ? activeSelectedFile.name : (selectedReport.documentTitle || "casework document");
      
      let currentTemplatesProgress: any = {};
      try {
        const saved = localStorage.getItem(getUserKey("OPA_TEMPLATES_PROGRESS") || "OPA_TEMPLATES_PROGRESS");
        if (saved) {
          currentTemplatesProgress = JSON.parse(saved);
        }
      } catch (e) {
        console.error("Failed to parse existing template progress:", e);
      }

      // 1. Build Form 33B Answer/Reply State
      const mappedDisagreedFacts = (selectedReport.redFlags || []).map((flag: any, idx: number) => ({
        id: "df-handover-" + Date.now() + "-" + idx,
        societyStatement: `[From Audited Document] "${flag.phraseDetected}"`,
        parentResponse: `This allegation is completely disputed. It represents an unverified subjective opinion or hearsay. Correct context: ${flag.explanation}`,
        supportingEvidence: flag.verifyRequirement || "Witnesses and school/medical logs.",
        legalReference: flag.legalReference || "⚠️ Statute citation unverified — confirm exact section with counsel before relying on this."
      }));

      // FIX: dedupe against facts already in the template — prevents duplicate rows
      // if this document was handed over more than once.
      const existingDisagreedFacts = currentTemplatesProgress?.form33b?.disagreedFacts || [];
      const seenStatements = new Set(existingDisagreedFacts.map((f: any) => f.societyStatement));
      const newDisagreedFacts = mappedDisagreedFacts.filter((f: any) => !seenStatements.has(f.societyStatement));
      const dedupedDisagreedFacts = [...existingDisagreedFacts, ...newDisagreedFacts];

      const meta = selectedReport.metadata || {};
      // BUG FIX (flagged in audit): fileNumber used to silently overwrite whatever case number
      // was already on this Answer with the most-recently-handed-over document's file number,
      // and every document's disagreedFacts got merged into one array with no per-row source
      // tag — meaning evidence from a different proceeding (different file number, different
      // child, different CAS agency) could end up cited as if it belonged to the case in the
      // header. Fix: never overwrite an existing case number with a different one; tag every
      // row with its own document's file number; record a hard warning on mismatch instead of
      // proceeding silently.
      const incomingFileNumber = (meta.fileNumber || "").trim();
      const existingCaseNumber = (currentTemplatesProgress?.form33b?.caseNumber || "").trim();
      const fileNumber = existingCaseNumber || incomingFileNumber || "";
      const caseNumberMismatch = !!incomingFileNumber && !!existingCaseNumber && incomingFileNumber !== existingCaseNumber;
      const applicantName = meta.applicantName || currentTemplatesProgress?.form33b?.applicantName || "";
      // BUG FOUND IN AUDIT: respondentName was hardcoded to a specific real person's name
      // ("Christopher Pelkie") — presumably the original developer's own name, left in from
      // testing. Every user of this shared, multi-account app (not a single-user personal tool —
      // see SignUpTab.tsx's Advocate Passport signup) would have had that name inserted as the
      // respondent AND the sworn affiant on their own real legal court documents. Fixed to read
      // the signed-in user's own profile name instead, falling back to an empty string (never a
      // fabricated or borrowed name) so the parent is prompted to fill in their own name.
      let currentUserName = "";
      try {
        const savedProfile = localStorage.getItem(getUserKey("OPA_USER_PROFILE") || "OPA_USER_PROFILE");
        if (savedProfile) currentUserName = JSON.parse(savedProfile)?.fullName || "";
      } catch (e) {
        console.warn("Failed to read user profile for form handover:", e);
      }
      const respondentName = currentTemplatesProgress?.form33b?.respondentName || currentUserName;
      const childNames = meta.childNames || currentTemplatesProgress?.form33b?.childNames || "";
      const hearingDate = meta.hearingDate || selectedReport.analysisDate || new Date().toISOString().slice(0, 10);

      const taggedNewDisagreedFacts = newDisagreedFacts.map((f: any) => ({ ...f, sourceFileNumber: incomingFileNumber || "UNKNOWN — verify before relying on this row" }));
      const dedupedDisagreedFactsTagged = [...existingDisagreedFacts, ...taggedNewDisagreedFacts];

      const caseNumberWarnings: string[] = [...(currentTemplatesProgress.caseNumberWarnings || [])];
      if (caseNumberMismatch) {
        caseNumberWarnings.push(
          `"${documentName}" is tagged with file number "${incomingFileNumber}", which does not match the case number already on this Answer ("${existingCaseNumber}"). This document was NOT merged into the case number field — its flags were still added below, tagged with their own file number. Do not file this Answer until you've confirmed with the court/your lawyer whether these are the same proceeding.`
        );
      }

      const newForm33b = {
        ...currentTemplatesProgress.form33b,
        courtRegistryName: currentTemplatesProgress?.form33b?.courtRegistryName || "Ontario Court of Justice",
        caseNumber: fileNumber,
        applicantName: applicantName,
        respondentName: respondentName,
        childNames: childNames,
        applicationDate: hearingDate,
        claimDetails: currentTemplatesProgress?.form33b?.claimDetails || "",
        agreedFacts: currentTemplatesProgress?.form33b?.agreedFacts || "",
        disagreedFacts: dedupedDisagreedFactsTagged,
        parentStatementOfFacts: currentTemplatesProgress?.form33b?.parentStatementOfFacts || ""
      };

      // 2. Build Affidavit State
      // BUG FIXED: this previously stamped every row with new Date() (today), regardless of
      // when the underlying event actually happened, and created a row even when the AI audit
      // found nothing determinable — producing exactly the padded, blank, today-dated rows seen
      // in exported affidavits. Now: skip rows with no real substance, and leave the date blank
      // (never fabricate one) so the parent is forced to enter the true date before export.
      const isSubstantive = (text: string) =>
        !!text && !/not determinable from this document|checked & compliant|^n\/?a$/i.test(text.trim());

      const mappedFactualEvents = (selectedReport.proceduralTimelineViolations || [])
        .filter((violation: any) => isSubstantive(violation.documentAssertion) || isSubstantive(violation.evaluation))
        .map((violation: any, idx: number) => ({
          id: "fe-handover-" + Date.now() + "-" + idx,
          date: "", // intentionally blank — real date must be confirmed and entered by the parent
          description: `[VERIFY DATE BEFORE SWEARING] ${violation.timelineRule}: The document asserts "${violation.documentAssertion}". Evaluation: ${violation.evaluation}`,
        category: "Court Filings",
        supportingExhibits: violation.citation || "Official Audit Logs"
      }));

      // FIX: same dedupe pattern applied to affidavit factual events.
      const existingFactualEvents = currentTemplatesProgress?.affidavit?.factualEvents || [];
      const seenDescriptions = new Set(existingFactualEvents.map((f: any) => f.description));
      const newFactualEvents = mappedFactualEvents.filter((f: any) => !seenDescriptions.has(f.description));
      const dedupedFactualEvents = [...existingFactualEvents, ...newFactualEvents];

      const newAffidavit = {
        ...currentTemplatesProgress.affidavit,
        courtRegistryName: currentTemplatesProgress?.affidavit?.courtRegistryName || "Family Court of Ontario",
        applicantName: applicantName,
        respondentName: respondentName,
        childNames: childNames,
        childBirthdates: currentTemplatesProgress?.affidavit?.childBirthdates || "",
        authorName: currentTemplatesProgress?.affidavit?.authorName || respondentName,
        isDraft: true,
        backgroundStatement: currentTemplatesProgress?.affidavit?.backgroundStatement || "",
        factualEvents: dedupedFactualEvents,
        childsPerspectiveText: currentTemplatesProgress?.affidavit?.childsPerspectiveText || "",
        proposedCareArrangement: currentTemplatesProgress?.affidavit?.proposedCareArrangement || "",
        exhibits: currentTemplatesProgress?.affidavit?.exhibits || []
      };

      // 3. Build Plan of Care
      const newPlanOfCare = {
        ...currentTemplatesProgress.planOfCare,
        childName: childNames || currentTemplatesProgress?.planOfCare?.childName || "",
        birthdate: currentTemplatesProgress?.planOfCare?.birthdate || "",
        livingArrangements: currentTemplatesProgress?.planOfCare?.livingArrangements || "",
        safetySupervision: currentTemplatesProgress?.planOfCare?.safetySupervision || "",
        educationNeeds: currentTemplatesProgress?.planOfCare?.educationNeeds || "",
        healthcareDevelopment: currentTemplatesProgress?.planOfCare?.healthcareDevelopment || "",
        cultureReligion: currentTemplatesProgress?.planOfCare?.cultureReligion || "",
        contactAccessArrangements: currentTemplatesProgress?.planOfCare?.contactAccessArrangements || "",
        parentSupportServices: currentTemplatesProgress?.planOfCare?.parentSupportServices || ""
      };

      const updatedTemplatesState = {
        ...currentTemplatesProgress,
        caseNumberWarnings,
        form33b: newForm33b,
        affidavit: newAffidavit,
        planOfCare: newPlanOfCare,
        activeBuilderTab: "answer-33b"
      };

      localStorage.setItem(getUserKey("OPA_TEMPLATES_PROGRESS") || "OPA_TEMPLATES_PROGRESS", JSON.stringify(updatedTemplatesState));
      localStorage.setItem(getUserKey("OPA_HANDOVER_ALERT") || "OPA_HANDOVER_ALERT", documentName);

      setLocation("/templates");
    } catch (error) {
      console.error("Handover failed:", error);
      alert("Handover failed. Please check the logs and ensure localStorage is available.");
    }
  };

  
  // Batch Processing Utility: Chunks large text files to ensure consistent API performance
  const chunkFilesForAnalysis = (files: OrganizedFile[]): OrganizedFile[] => {
    const MAX_TEXT_LENGTH = 60000;
    const processedList: OrganizedFile[] = [];

    for (const file of files) {
      if (file.mimeType === "text/plain" && file.content && file.content.length > MAX_TEXT_LENGTH) {
        let offset = 0;
        let partNum = 1;
        const totalParts = Math.ceil(file.content.length / MAX_TEXT_LENGTH);
        
        while (offset < file.content.length) {
          const chunkContent = file.content.substring(offset, offset + MAX_TEXT_LENGTH);
          processedList.push({
            ...file,
            id: `${file.id}-part${partNum}`,
            name: `${file.name.replace(/\.txt$/i, '')} (Part ${partNum} of ${totalParts}).txt`,
            content: chunkContent
          });
          offset += MAX_TEXT_LENGTH;
          partNum++;
        }
      } else {
        processedList.push(file);
      }
    }
    return processedList;
  };

    // Multiple File Uploader (Supports up to 15 concurrent slots)
  const handleMultipleFilesUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files as FileList | null ?? []);
    event.currentTarget.value = "";
    if (files.length) void enqueueCaseFileUpload(files);
  };

  const enqueueCaseFileUpload = (files: File[]): Promise<void> => {
    const limitError = pickerLimitError(files.length);
    if (limitError) {
      showUploadError(limitError);
      return Promise.resolve();
    }
    const workspaceTarget = captureAnalysisWorkspaceTarget();
    const owner = currentQueueOwner();
    const generation = pickerMountGeneration.current;
    const isCurrent = () => pickerMountGeneration.current === generation && currentQueueOwner() === owner;
    const run = pickerUploadChain.current.then(async () => {
      if (isCurrent()) await uploadCaseFiles(files, workspaceTarget, isCurrent);
    }).catch(() => {
      if (isCurrent()) {
        setBulkProgress("");
        showUploadError("This file selection could not be read. Please try uploading it again.");
      }
    });
    pickerUploadChain.current = run;
    return run;
  };

  const waitForSingleAnalyzer = async (isCurrent: () => boolean): Promise<void> => {
    // A manual retry or a reloaded job can also be active outside the file picker chain.
    for (let busy = foregroundAnalysisGate.current ?? recoveryAnalysisGate.current; isCurrent() && busy;
      busy = foregroundAnalysisGate.current ?? recoveryAnalysisGate.current) await busy;
  };

  const pickerLimitError = (count: number): string | null => {
    const customFilesCount = organizedFilesRef.current.filter(f => !f.id.startsWith("preloaded-")).length;
    if (customFilesCount + count > 20) return "You have reached the maximum allowed limit of 20 files.";
    if (count > 15) return "Bulk analyze limit: You can upload up to 15 concurrent files in a single batch for quick analyze. Please select fewer files to upload in this batch.";
    return null;
  };

  const uploadCaseFiles = async (filesArray: File[], workspaceTarget: AnalysisWorkspaceTarget | null, isCurrent: () => boolean) => {
    // Prior submissions might have added files since this group was queued.
    const limitError = pickerLimitError(filesArray.length);
    if (limitError) { showUploadError(limitError); return; }
    setCustomUploadError("");
    setBulkProgress(`Concurrently processing ${filesArray.length} files for speedy results...`);

    const refusedUploads: string[] = [];
    const loadedFiles: OrganizedFile[] = (await Promise.all(filesArray.map(async (f) => {
      let parsedContent = "";
      let finalName = f.name;
      const nameL = f.name.toLowerCase();
      // Some browsers leave File.type empty for PDFs, DOCX, and common image formats.
      const inferredMimeType = nameL.endsWith(".pdf") ? "application/pdf"
        : nameL.endsWith(".docx") ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : nameL.endsWith(".doc") ? "application/msword"
        : nameL.endsWith(".png") ? "image/png"
        : /\.(jpe?g)$/.test(nameL) ? "image/jpeg"
        : nameL.endsWith(".webp") ? "image/webp"
        : nameL.endsWith(".gif") ? "image/gif"
        : nameL.endsWith(".heic") ? "image/heic"
        : nameL.endsWith(".heif") ? "image/heif"
        : nameL.endsWith(".txt") ? "text/plain"
        : "";
      let finalMimeType = f.type || inferredMimeType || "application/octet-stream";

      // HEIC/HEIF photos are sent as uploaded: the server recognises them and OCRs them natively. (The former
      // in-browser converter required 'unsafe-eval' in the Content Security Policy.)
      const processedFile: File | Blob = f;

      const isAudio = finalMimeType.startsWith("audio/") || 
                      nameL.endsWith(".mp3") || 
                      nameL.endsWith(".wav") || 
                      nameL.endsWith(".m4a") || 
                      nameL.endsWith(".webm") || 
                      nameL.endsWith(".ogg");

      if (isAudio) {
        const audioBase64 = await new Promise<string>((resolve, reject) => {
          const fileReader = new FileReader();
          fileReader.onerror = fileReader.onabort = () => reject(new Error("The recording could not be read."));
          fileReader.onload = () => {
            const raw = fileReader.result as string;
            resolve(raw.split(",")[1] || ""); // Base64 chunk
          };
          fileReader.readAsDataURL(processedFile);
        });
        if (!isCurrent()) return null;

        try {
          const response = await apiFetch("/api/transcribe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              audioData: audioBase64,
              mimeType: f.type || "audio/wav",
              fileName: f.name
            })
          });

          const responseData = await safeReadJson(response);
          parsedContent = responseData.transcribedText;
          finalName = responseData.fileName;
          finalMimeType = "application/pdf"; // Stored in PDF format
        } catch (error: any) {
          // A refusal (e.g. transcription needs a paid plan) is not a transcript: leave the recording out of the batch.
          if (error instanceof ApiResponseError) {
            refusedUploads.push(`${f.name}: ${error.message}`);
            return null;
          }
          console.error("Automated audio transcription failed:", error);
          parsedContent = `IN THE ONTARIO FAMILY COURT OF JUSTICE\n\nRECORDING STATEMENT FOR: ${f.name}\n\n[SYSTEM TRANSCRIBING PIPE WARNING]: The automated transcription queue failed to reach the model. Falling back to parent raw audio metadata representation.\nReason: ${error.message || error}\nPencil notes: Please contact your legal advisor.`;
          finalName = `Transcript - ${f.name.replace(/\.[^/.]+$/, "")}.pdf`;
          finalMimeType = "application/pdf";
        }
      } else if (finalMimeType === "text/plain") {
        parsedContent = await new Promise<string>((resolve, reject) => {
          const fileReader = new FileReader();
          fileReader.onerror = fileReader.onabort = () => reject(new Error("The text file could not be read."));
          fileReader.onload = () => resolve(fileReader.result as string || "");
          fileReader.readAsText(processedFile);
        });
      } else {
        parsedContent = await new Promise<string>((resolve, reject) => {
          const fileReader = new FileReader();
          fileReader.onerror = fileReader.onabort = () => reject(new Error("The file could not be read."));
          fileReader.onload = () => {
            const raw = fileReader.result as string;
            resolve(raw.split(",")[1] || ""); // Base64 chunk
          };
          fileReader.readAsDataURL(processedFile);
        });
      }

      // Quick folder auto-categorization engine based on matching names
      let categoryIndex: OrganizedFile["category"] = "Evidence & Loggers";
      if (!isAudio) {
        if (nameL.includes("cas") || nameL.includes("notice") || nameL.includes("letter") || nameL.includes("report") || nameL.includes("visit")) {
          categoryIndex = "CAS Correspondence";
        } else if (nameL.includes("court") || nameL.includes("brief") || nameL.includes("affidavit") || nameL.includes("motion") || nameL.includes("form") || nameL.includes("rule")) {
          categoryIndex = "Court Filings";
        } else if (nameL.includes("police") || nameL.includes("medical") || nameL.includes("school") || nameL.includes("therapy")) {
          categoryIndex = "Children Services";
        }
      } else {
        categoryIndex = "Evidence & Loggers";
      }

      return {
        id: "upload-" + Date.now() + "-" + Math.random().toString(36).substr(2, 9),
        name: finalName,
        type: finalMimeType,
        size: processedFile.size,
        content: parsedContent,
        category: categoryIndex,
        uploadedAt: new Date().toISOString(),
        mimeType: finalMimeType,
        analysisStatus: "pending"
      };
    }))).filter((file) => file !== null) as OrganizedFile[];
    await waitForSingleAnalyzer(isCurrent);
    if (!isCurrent()) return;
    if (refusedUploads.length) showUploadError(refusedUploads.join(" "));

    const chunkedFiles = chunkFilesForAnalysis(loadedFiles);
    setOrganizedFiles(prev => [...prev, ...chunkedFiles]);
    setSelectedFileId(chunkedFiles[0]?.id || null);
    setSelectedReport(null);
    // Single-file uploads use full streaming and stage callbacks; batches use parallel engine
    if (chunkedFiles.length === 1) {
      // The single-file path shows its own progress, so the upload message is cleared once the file is read.
      setBulkProgress("");
      await triggerSingleAnalysis(chunkedFiles[0], workspaceTarget, isCurrent);
    } else if (chunkedFiles.length > 1) {
      await runParallelBulkAnalysis(chunkedFiles, workspaceTarget, isCurrent);
    } else {
      setBulkProgress("");
    }
  };

  // Concurrency-Controlled Bulk Analysis Engine (< 2 Minutes Guarantee)
  const runParallelBulkAnalysis = async (filesToAnalyzeList: OrganizedFile[], workspaceTarget = captureAnalysisWorkspaceTarget(), isCurrent = () => true) => {
    if (!isCurrent()) return;
    const localIds = new Map(filesToAnalyzeList.map(file => [file.id, saveUploadedToWorkspace(workspaceTarget, file)]));
    setIsBulkAnalyzing(true);
    setBulkProgress(`Initializing fast parallel analysis pipeline for ${filesToAnalyzeList.length} files...`);

    const fileIds = filesToAnalyzeList.map(f => f.id);

    // Update statuses to analyzing/queued style
    setOrganizedFiles(prev => prev.map(f => 
      fileIds.includes(f.id) ? { ...f, analysisStatus: "analyzing" } : f
    ));

    const totalFiles = filesToAnalyzeList.length;
    let completedCount = 0;
    // Collected here instead of firing the cross-document timeline pass per-file: that used to
    // fire one full /api/case-timeline call (its own expensive LLM request) per file as each
    // one finished, so a batch of N files fired N increasingly-redundant timeline calls that
    // competed with the analyze/extract-text requests above for the same rate-limited API,
    // making the whole batch slower the more files it had. One call after the batch settles
    // gets the same up-to-date timeline for a fraction of the requests.
    const extractedContentById: Record<string, string> = {};
    const reportsById: Record<string, AnalysisReport> = {};
    try {
      const concurrencyLimit = 5;
      const queue = [...filesToAnalyzeList];
      let activeCount = 0;

      await new Promise<void>((resolve) => {
        const processNext = async () => {
          if (!isCurrent()) queue.length = 0;
          if (queue.length === 0 && activeCount === 0) {
            resolve();
            return;
          }

          while (activeCount < concurrencyLimit && queue.length > 0) {
            const file = queue.shift()!;
            activeCount++;

            (async () => {
              // One id for every attempt on this file. A retry therefore reaches the same analysis on the server: a
              // saved report is returned, a running job is followed, and nothing is charged twice.
              const fileAnalysisId = newAnalysisJobId();
              let textForFile = file.content;
              try {
                const dataResult = await runAnalysisWithRetry({
                  attempt: async () => {
                    const payload: any = {};
                    let extractedText = file.content;
                    if (extractedContentById[file.id]) {
                      extractedText = extractedContentById[file.id];
                    }

                    const isRawBase64 = file.mimeType !== "text/plain" &&
                      (extractedText.startsWith("JVBER") || /^[A-Za-z0-9+/=]{100,}/.test(extractedText.slice(0, 100)));

                    if (!isRawBase64) {
                      payload.textContent = extractedText;
                    } else {
                      const extractResponse = await apiFetch("/api/extract-text", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          fileData: { base64: file.content, mimeType: file.mimeType, fileName: file.name },
                        }),
                      });
                      // safeReadJson throws an ApiResponseError (status, code, retryable) for any non-2xx response.
                      const extractResult = await safeReadJson(extractResponse);
                      if (!isCurrent()) throw new ApiResponseError("Upload cancelled.", 0, "CANCELLED", false);
                      requireCompleteExtraction(extractResult);
                      if (!extractResult.extractedText) {
                        throw new Error("No readable text could be extracted from this document.");
                      }
                      payload.textContent = extractResult.extractedText;
                      extractedContentById[file.id] = extractResult.extractedText;
                      setOrganizedFiles(prev => prev.map(f => f.id === file.id
                        ? { ...f, sourcePages: extractResult.pages, originalContent: f.originalContent ?? f.content, content: extractResult.extractedText } : f));
                    }
                    textForFile = payload.textContent;

                    if (!isCurrent()) throw new ApiResponseError("Upload cancelled.", 0, "CANCELLED", false);
                    const response = await apiFetch("/api/analyze", {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        "Accept": "application/json",
                        "X-Analysis-Id": fileAnalysisId,
                      },
                      body: JSON.stringify({ ...payload, mode: analysisMode, model: claudeModel })
                    });
                    // A non-2xx response throws an ApiResponseError that the shared policy classifies; a queued
                    // (HTTP 202) Forensic scan is followed to its finished report.
                    return readAnalysisResponse(response, undefined, { fetcher: apiFetch, isCancelled: () => !isCurrent() });
                  },
                  recover: () => recoverAnalysisReport(fileAnalysisId, { isCancelled: () => !isCurrent() }),
                  isCancelled: () => !isCurrent(),
                  onWait: (wait) => {
                    setBulkProgress(`${file.name}: ${wait.reason} Trying again in ${Math.round(wait.waitMs / 1000)} seconds.`);
                  },
                });

                if (!isCurrent()) return;
                // Update UI for this individual file as soon as it's done. The real extracted text is persisted onto
                // content, so downstream features (Cross-Document Timeline, case chat) read the document's text.
                setOrganizedFiles(prev => prev.map(f =>
                  f.id === file.id ? { ...f, analysisStatus: "completed", analysisReport: dataResult, analysisError: undefined, content: textForFile || f.content } : f
                ));
                // Show the first completed report so its case brief and handover are usable,
                // including when an earlier file in the batch failed.
                setSelectedReport(current => current ?? dataResult);
                autoUploadToTemplates(dataResult, file.name, file.id);
                await saveCompletedToWorkspace(workspaceTarget, analysisMode === "fast" ? "basic" : "deep", dataResult, textForFile, file, localIds.get(file.id));
                extractedContentById[file.id] = textForFile || file.content;
                reportsById[file.id] = dataResult;

                completedCount++;
                setBulkProgress(`Audited ${completedCount} of ${totalFiles} files.`);
              } catch (error: any) {
                if (!isCurrent()) return;
                console.error(`Analysis failed for ${file.name}:`, error);
                const reason = error?.message || "Analysis failed. Please retry.";
                setOrganizedFiles(prev => prev.map(f =>
                  f.id === file.id ? { ...f, analysisStatus: "failed", analysisError: reason } : f
                ));
              } finally {
                activeCount--;
                void processNext();
              }
            })();
          }
        };
        processNext();
      });

    } catch (error) {
      console.error("Bulk analysis failed:", error);
    } finally {
      if (isCurrent()) {
        setIsBulkAnalyzing(false);
        setBulkProgress("");
        fetchCreditBalance();
      }
    }
  };

  // After a sign-in problem, the parent signs in again and the same saved job is polled once more. Nothing is
  // started or charged: the analysis id and the job id are unchanged.
  const resumeAfterSignIn = async () => {
    try {
      await signInMinimal();
    } catch {
      // Sign-in was cancelled or blocked. The saved job stays, and the same action is offered again.
      return;
    }
    setSingleAnalysisErrorCode(null);
    setSingleAnalysisError("");
    setJobResumeAttempt(n => n + 1);
  };

  // The saved-job banner shows only for states where the job may still be on the server.
  const recoveryState = recoveryStateFor(singleAnalysisErrorCode);
  const savedJobBannerState: RecoveryState | null = showsSavedJobBanner(recoveryState) ? recoveryState : null;

  // Polls the saved job again. The job id is the one already on the server; nothing new is started.
  const checkSavedJobAgain = (jobId: string) => {
    setSingleAnalysisErrorCode(null);
    setSingleAnalysisError("");
    setActiveJobId(jobId);
    setJobResumeAttempt(n => n + 1);
  };

  // The parent chose to stop following a job the server no longer has. Only the saved pointer is removed;
  // the file's in-session analysis id stays so an explicit Start again reuses it.
  const dismissSavedJob = () => {
    const owner = currentQueueOwner();
    if (owner && activeJobId) forgetAnalysisRecoveryTarget(owner, activeJobId);
    forgetAnalysisJobId();
    setActiveJobId(null);
    setSingleAnalysisErrorCode(null);
    setSingleAnalysisError("");
  };

  // Re-run single analysis on demand
  const triggerSingleAnalysis = async (file: OrganizedFile, workspaceTarget = captureAnalysisWorkspaceTarget(), isCurrent = () => true) => {
    if (!isCurrent() || analysisInFlightRef.current || recoveryAnalysisGate.current) return; // never two analyses at once
    analysisInFlightRef.current = true;
    let releaseForeground!: () => void;
    const gate = new Promise<void>(resolve => { releaseForeground = resolve; });
    foregroundAnalysisGate.current = gate;
    stopWaitingRef.current = false;
    setIsSingleAnalyzing(true);
    setCompletedSections([]);
    setPreliminaryBrief("");
    setSingleAnalysisErrorCode(null);
    setSingleAnalysisError("");
    setSelectedReport(null);
    setAnalyzerState("UPLOADING");
    setStreamingProgress({ stage: "uploading", percent: 10, message: "Preparing document for analysis..." });

    setOrganizedFiles(prev => prev.map(f => 
      f.id === file.id ? { ...f, analysisStatus: "analyzing", analysisError: undefined } : f
    ));

    // A Retry of a file already started under an id reuses that id: the server answers it from the saved record
    // (or re-runs it under the same credit reservation) instead of charging a second analysis.
    const analysisId = analysisIdForRetry(file.analysisId, newAnalysisJobId);
    const workspaceMode = analysisMode === "fast" ? "basic" : "deep";
    const localDocumentId = saveUploadedToWorkspace(workspaceTarget, file);
    if (workspaceTarget) saveAnalysisRecoveryTarget({ ...workspaceTarget, jobId: analysisId, fileId: file.id, mode: workspaceMode, localDocumentId });
    setOrganizedFiles(prev => prev.map(f => (f.id === file.id ? { ...f, analysisId } : f)));
    // Persist the job ID so it can be recovered after a page reload. Do NOT set activeJobId here:
    // that starts the recovery poller alongside this live request, which overwrote real progress
    // (e.g. during text extraction) with status-endpoint data and left the UI stuck at 45%.
    saveAnalysisJobId(analysisId);

    try {
      const payload: any = {};
      let extractedText = file.content;
      const isRawBase64 = file.mimeType !== "text/plain" && 
        (extractedText.startsWith("JVBER") || /^[A-Za-z0-9+/=]{100,}/.test(extractedText.slice(0, 100)));

      if (!isRawBase64) {
        payload.textContent = extractedText;
      } else {
        setAnalyzerState("EXTRACTING");
        setStreamingProgress({ stage: "extracting", percent: 20, message: "Extracting document text & verifying structure..." });
        setSingleAnalysisError("");
        const extractResponse = await apiFetch("/api/extract-text", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileData: {
              base64: file.content,
              mimeType: file.mimeType,
              fileName: file.name,
            },
          }),
        });

        const extractResult = await safeReadJson(extractResponse);
        if (!isCurrent()) return;
        if (!extractResponse.ok) {
          throw new Error(extractResult.error || `Text extraction failed (${extractResponse.status})`);
        }
        requireCompleteExtraction(extractResult);
        if (!extractResult.extractedText) {
          throw new Error("No readable text could be extracted from this document.");
        }
        payload.textContent = extractResult.extractedText;
        setOrganizedFiles(prev => prev.map(f => f.id === file.id
          ? { ...f, sourcePages: extractResult.pages, originalContent: f.originalContent ?? f.content, content: extractResult.extractedText } : f));
      }

      if (workspaceTarget) saveAnalysisRecoveryTarget({
        ...workspaceTarget, jobId: analysisId, fileId: file.id, mode: workspaceMode,
        documentId: verifiedDocumentKey(payload.textContent || ""), localDocumentId,
      });

      // One analysis per click, retried under the shared policy (shared/analyzerRetryPolicy.ts). Every attempt carries
      // this analysisId, so the server returns the saved report or the running job instead of charging twice. A dropped
      // connection follows the job record; it never re-sends a new analysis.
      const followServerJob = () => {
        setStreamingProgress(prev => ({ ...prev, message: "Reconnecting to your analysis on the server..." }));
        return recoverAnalysisReport(analysisId, { isCancelled: () => stopWaitingRef.current || !isCurrent(), onProgress: applyJobProgress });
      };

      let report: any = null;
      setAnalyzerState("AUTHENTICATING");
      setStreamingProgress({ stage: "verifying_access", percent: 30, message: "Verifying account authorization & entitlements..." });
      const storedSessionToken = localStorage.getItem(getUserKey("ps_session_token") || "ps_session_token") || undefined;
      const postAnalysis = () => apiFetch("/api/analyze", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "text/event-stream, application/json",
          "X-Analysis-Id": analysisId,
        },
        body: JSON.stringify({
          ...payload,
          mode: analysisMode,
          model: claudeModel,
          stream: true,
          analysisId,
          sessionId: storedSessionToken,
        })
      });
      report = await runAnalysisWithRetry({
        attempt: async () => {
          const response = await postAnalysis();
          if (response.status === 202) {
            return readAnalysisResponse(response, {
              onStage: (stage, percent, message) => {
                setLastActivityAt(Date.now());
                setIsProcessingStalled(false);
                setStreamingProgress(prev => ({ ...prev, stage, percent: Math.max(prev.percent, percent), message }));
              },
            }, { isCancelled: () => stopWaitingRef.current || !isCurrent() });
          }
          const isStream = (response.headers.get("content-type") || "").includes("text/event-stream");
          // A JSON reply is a saved report (200) or an error (thrown by safeReadJson with its code and retryable flag).
          if (!isStream) return safeReadJson(response);
          return readAnalysisEventStream(response, {
            onStage: (stage, percent, message) => {
              setLastActivityAt(Date.now());
              setIsProcessingStalled(false);
              if (stage === "extracting") setAnalyzerState("EXTRACTING");
              else if (stage === "verifying_access") setAnalyzerState("VERIFYING_ACCESS");
              else if (stage === "reviewing_evidence" || stage === "identifying_legal_issues" || stage === "building_chronology") setAnalyzerState("ANALYZING");
              else if (stage === "verifying_findings") setAnalyzerState("VALIDATING");
              else if (stage === "preparing_report") setAnalyzerState("SAVING");
              setStreamingProgress(prev => ({ stage, percent: Math.max(prev.percent, percent), message }));
            },
            onSection: (section, data) => {
              setLastActivityAt(Date.now());
              setIsProcessingStalled(false);
              if (section === "preliminaryBrief" && typeof data?.text === "string") {
                setPreliminaryBrief(data.text);
                return;
              }
              setCompletedSections(prev => (prev.includes(section) ? prev : [...prev, section]));
            },
            onHeartbeat: () => {
              setLastActivityAt(Date.now());
              setIsProcessingStalled(false);
            },
            onError: () => {
              setAnalyzerState("ERROR");
            }
          });
        },
        recover: followServerJob,
        isCancelled: () => stopWaitingRef.current || !isCurrent(),
        onWait: (wait) => {
          setStreamingProgress(prev => ({ ...prev, message: `${wait.reason} Trying again in ${Math.round(wait.waitMs / 1000)} seconds.` }));
        },
      });

      if (!isCurrent()) return;
      if (!report.complianceMatrix) {
        try {
          report.complianceMatrix = buildComplianceMatrixFromReport(
            {
              documentType: report.documentType,
              executiveSummary: report.fileSummary,
              statutoryFindings: (report.redFlags || []).map((rf: any) => ({
                title: rf.category,
                statute: rf.legalReference,
                description: rf.explanation,
                severity: rf.severity,
                evidenceQuotes: rf.phraseDetected ? [rf.phraseDetected] : [],
              })),
              contradictions: (report.contradictions || []).map((c: any) => ({
                claim: c.statementA || c.description,
                counterEvidence: c.statementB || c.counterEvidence,
                significance: c.explanation || c.significance,
              })),
            },
            payload.textContent || file.content || ""
          );
        } catch (e) {
          console.warn("Unable to generate client fallback compliance matrix", e);
        }
      }

      setSelectedReport(report);
      setAnalyzerState("COMPLETE");
      setIsRecoveringJob(false);
      setIsSingleAnalyzing(false);
      setIsProcessingStalled(false);

      if (analysisMode === "fast") {
        setQuickReviewSnapshots(prev => {
          const updated = { ...prev, [file.id]: report };
          try { localStorage.setItem(getUserKey("OPA_QUICK_REVIEW_SNAPSHOTS") || "OPA_QUICK_REVIEW_SNAPSHOTS", JSON.stringify(updated)); }
          catch {}
          return updated;
        });
        setActiveReportMode("quick");
      } else {
        setDeepScanReports(prev => {
          const updated = { ...prev, [file.id]: report };
          try { localStorage.setItem(getUserKey("OPA_DEEPSCAN_REPORTS") || "OPA_DEEPSCAN_REPORTS", JSON.stringify(updated)); }
          catch {}
          return updated;
        });
        setActiveReportMode("deep");
      }

      // BUG FIX (flagged in audit, same root cause as the bulk-upload path above): persist the
      // real extracted text onto content, not just the analysis report, so the Cross-Document
      // Timeline and RAG case chat get real text instead of leftover raw base64 for this file.
      setOrganizedFiles(prev => prev.map(f => 
        f.id === file.id ? { ...f, analysisStatus: "completed", analysisReport: report, analysisError: undefined, analysisId: undefined, content: payload.textContent || f.content } : f
      ));
      // Tier comes from the account balance already loaded in this component. Omitted when unknown or for admin testing accounts.
      const analyticsTier = creditBalance && !creditBalance.isAdminEntitled
        ? (creditBalance.tier.toLowerCase() === "free" ? "free" : "paid")
        : undefined;
      trackEvent("analysis_completed", { pathname: "/document-analyzer", tier: analyticsTier });
      autoUploadToTemplates(report, file.name, file.id);
      // Commit to the browser before discarding the job pointer so a reload can recover the same report.
      await saveCompletedToWorkspace(workspaceTarget, workspaceMode, report, payload.textContent || "", file, localDocumentId);
      if (!isCurrent()) return;
      if (workspaceTarget) forgetAnalysisRecoveryTarget(workspaceTarget.owner, analysisId);
      forgetAnalysisJobId();
      setActiveJobId(null);

    } catch (err: any) {
      if (!isCurrent()) return;
      if (err?.code === "CANCELLED") {
        // The parent chose to stop waiting. The job id stays saved so a reload can still recover it.
        return;
      }
      setAnalyzerState("ERROR");
      setSingleAnalysisErrorCode(err?.code || null);
      if (keepsSavedJobAfterError(err?.code)) {
        // The analysis is saved on the server and may already be paid for. Keep it: the parent signs in
        // again and polling resumes this same job. Retry would start a new analysis, so it is not offered.
        setActiveJobId(analysisId);
      } else {
        if (workspaceTarget) forgetAnalysisRecoveryTarget(workspaceTarget.owner, analysisId);
        forgetAnalysisJobId();
        setActiveJobId(null);
      }
      if (err.isRateLimit || err.status === 429) {
        setRateLimitCountdown(30);
      }
      const errMsg = err.message || "Failed single scan.";
      trackEvent("analysis_failed", { pathname: "/document-analyzer" });
      setSingleAnalysisError(errMsg);
      setIsRecoveringJob(false);
      setIsSingleAnalyzing(false);
      setIsProcessingStalled(false);
      setOrganizedFiles(prev => prev.map(f => 
        f.id === file.id ? { ...f, analysisStatus: "failed", analysisError: errMsg } : f
      ));
    } finally {
      analysisInFlightRef.current = false;
      if (foregroundAnalysisGate.current === gate) foregroundAnalysisGate.current = null;
      releaseForeground();
      if (isCurrent()) {
        setIsSingleAnalyzing(false);
        setIsRecoveringJob(false);
        setIsProcessingStalled(false);
        fetchCreditBalance();
      }
    }
  };

  // Delete document
  const handleDeleteFile = (id: string, name: string) => {
    const target = organizedFiles.find(f => f.id === id);
    const isRunning = target?.analysisStatus === "analyzing" || (id === selectedFileId && (isSingleAnalyzing || isRecoveringJob));
    setConfirmModal({
      message: `Remove "${name}"?`,
      description: isRunning
        ? "This document's analysis is still running. Removing it does not cancel the analysis on our server, and it does not restore the analysis credit this run used. The result may still finish on the server, but it will not appear here."
        : "This will remove the file from your local Case File Organizer. You will need to upload it again to run future audits.",
      onConfirm: () => {
        setOrganizedFiles(prev => prev.filter(f => f.id !== id));
        if (selectedFileId === id) {
          setSelectedFileId(null);
          setSelectedReport(null);
        }
      }
    });
  };

  // Auto-fill and execute RAG prompt for testing and clarity
  const triggerSampleRAGQuery = (queryText: string) => {
    setChatInput(queryText);
    executeRAGQuery(queryText);
  };

  // RAG Search Query Client-Side Trigger
  const executeRAGQuery = async (forcedQuery?: string) => {
    const activeQuery = forcedQuery || chatInput;
    if (!activeQuery.trim()) return;

    // Append user query message
    const userMsg: RAGChatMessage = {
      id: "user-" + Date.now(),
      sender: "user",
      text: activeQuery,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };

    setRAGChatMessages(prev => [...prev, userMsg]);
    setChatInput("");
    setIsRAGQuerying(true);

    try {
      // Prepare the RAG context: Map organized file text inputs
      const filesContextPayload = organizedFiles.map(f => ({
        name: f.name,
        category: f.category,
        content: f.content
      }));

      // Include the real conversation so far — this is what lets the assistant behave like an
      // actual ongoing conversation (catching that "you told me X two messages ago, this new
      // document says Y") instead of answering every message as if it's the first one asked.
      const conversationHistory = ragChatMessages
        .filter(m => m.text && m.text.trim())
        .map(m => ({ role: m.sender === "user" ? "user" : "assistant", content: m.text }));

      const res = await apiFetch("/api/rag-query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: activeQuery,
          history: conversationHistory,
          files: filesContextPayload,
          model: claudeModel,
          focus: claudeFocus
        })
      });

      const data = await safeReadJson(res);

      if (!res.ok) {
        throw new Error(data.error || `Case chat request failed (${res.status})`);
      }

      const aiMsg: RAGChatMessage = {
        id: "ai-" + Date.now(),
        sender: "ai",
        text: data.answer,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        citations: data.citations
      };

      setRAGChatMessages(prev => [...prev, aiMsg]);
    } catch (err: any) {
      const errorMsg: RAGChatMessage = {
        id: "ai-err-" + Date.now(),
        sender: "ai",
        text: `**RAG Connection Exception:** ${err.message || "Unable to reach the server RAG agent."} Please confirm you have your \`ANTHROPIC_API_KEY\` added in the settings secrets.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      };
      setRAGChatMessages(prev => [...prev, errorMsg]);
    } finally {
      setIsRAGQuerying(false);
    }
  };

  // Helper file styling category mapping
  const getCategoryColor = (cat: OrganizedFile["category"]) => {
    switch (cat) {
      case "CAS Correspondence": return "text-brand-600 bg-brand-50 border-brand-100";
      case "Court Filings": return "text-amber-700 bg-amber-50 border-amber-100";
      case "Evidence & Loggers": return "text-emerald-700 bg-emerald-50 border-emerald-100";
      case "Children Services": return "text-sky-700 bg-sky-50 border-sky-100";
      default: return "text-purple-700 bg-purple-50 border-purple-100";
    }
  };

  const getFileStatusIcon = (status: OrganizedFile["analysisStatus"]) => {
    switch (status) {
      case "completed":
        return <CheckCircle className="w-4 h-4 text-emerald-600 fill-emerald-50" />;
      case "analyzing":
        return <Loader2 className="w-4 h-4 text-brand-600 animate-spin" />;
      case "failed":
        return <AlertTriangle className="w-4 h-4 text-rose-500" />;
      default:
        return <Clock className="w-4 h-4 text-slate-400" />;
    }
  };

  // Mount custom print trigger for footer
  useEffect(() => {
    const handleFooterPrint = (e: Event) => {
      const customEvent = e as CustomEvent;
      if (customEvent.detail?.type === "document-analyzer") {
        printAnalyzer();
      }
    };
    window.addEventListener("trigger-print-pdf", handleFooterPrint);
    return () => window.removeEventListener("trigger-print-pdf", handleFooterPrint);
  }, [activeTab, ragChatMessages, selectedReport, organizedFiles, selectedFileId, redactionEnabled, deepScanReports, quickReviewSnapshots]);

  // "parent" is the default download (plain-language report). "professional" is the full analysis brief.
  const printAnalyzer = (reportMode: "combined" | "quick" | "deep" = "combined", printVariant: "parent" | "professional" = "parent") => {
    const quickReport = activeSelectedFile && (quickReviewSnapshots[activeSelectedFile.id] || activeSelectedFile.analysisReport);
    const rawDeepReport = activeSelectedFile && deepScanReports[activeSelectedFile.id];
    // A redacted copy removes free text and names before anything is written, and keeps no chat text.
    const deepReport = redactionEnabled && rawDeepReport ? redactForExport(rawDeepReport) : rawDeepReport;
    const displayFileName = redactionEnabled ? "Analysis report" : activeSelectedFile?.name;
    if (reportMode === "deep" && !deepReport) { alert("No completed Deep Scan is available for this document."); return; }
    if (reportMode === "quick" && !quickReport) { alert("No Quick Review is available for this document."); return; }
    const printWindow = window.open("", "_blank");
    if (!printWindow) {
      alert("Please allow popups to save/print the RAG consultation history or analysis reports.");
      return;
    }
    if (PARENT_REPORT_UI_ENABLED && printVariant === "parent" && (reportMode === "quick" || reportMode === "deep")) {
      const parentSource = reportMode === "quick"
        ? (redactionEnabled && quickReport ? redactForExport(quickReport) : quickReport)
        : deepReport;
      if (parentSource) {
        printWindow.document.write(renderParentReportHtml(parentSource as Record<string, any>, {
          documentTitle: displayFileName || "Uploaded document",
          reportLabel: reportMode === "quick" ? "Quick Review" : "Forensic Deep Scan",
          detail: reportMode === "quick" ? "quick" : "full",
          redacted: redactionEnabled,
        }));
        printWindow.document.close();
        finishPrintWindow(printWindow);
        return;
      }
    }

    let title = "Document Audit & Case File Explorer";
    let bodyContent = "";
    // Quick Review exports use the original snapshot, not the merged on-screen report.
    const sourceReport = reportMode === "quick" ? quickReport : selectedReport;
    const redactedReport = sourceReport && redactionEnabled ? redactForExport(sourceReport) : null;
    const reportForExport = redactedReport && sourceReport
      ? {
          ...redactedReport,
          documentTitle: "Analysis report",
          forensicVerification: redactedReport.forensicVerification && sourceReport.forensicVerification
            ? { ...redactedReport.forensicVerification, status: sourceReport.forensicVerification.status }
            : redactedReport.forensicVerification,
        }
      : sourceReport;

    const sharedStyle = `
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
      <link rel="stylesheet" data-print-fonts href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&amp;family=Playfair+Display:ital,wght@0,700;1,700&amp;display=swap" />
      <style>
        body {
          font-family: 'Inter', sans-serif;
          color: #1e293b;
          margin: 40px;
          line-height: 1.6;
          background-color: #fff;
        }
        .no-print-btn {
          background-color: #4f46e5;
          color: white;
          border: none;
          padding: 10px 18px;
          font-family: 'Inter', sans-serif;
          font-size: 13px;
          font-weight: bold;
          border-radius: 6px;
          cursor: pointer;
          margin-bottom: 25px;
        }
        @page { size: A4; margin: 13mm 12mm 16mm; @bottom-center { content: "CYFSA Navigator — Page " counter(page) " of " counter(pages); font-family: sans-serif; font-size: 8px; color: #64748b; } }
        @media print {
          .no-print-btn { display: none !important; }
          body { margin: 0; line-height: 1.35; font-size: 10px; }
          .section-card { padding: 10px !important; margin-bottom: 10px !important; break-inside: auto !important; }
          .data-table { width: 100%; table-layout: fixed; }
          .data-table td, .data-table th { overflow-wrap: anywhere; padding: 5px !important; font-size: 9px; vertical-align: top; }
          .data-table tr { break-inside: auto !important; }
          .finding { break-inside: avoid; margin: 5px 0; overflow-wrap: anywhere; }
          .section-title { break-after: avoid; margin-bottom: 8px !important; }
          .end-matter .legal-notice { margin-top: 14px; padding: 8px 10px; font-size: 9px; }
          .end-matter { break-before: avoid; page-break-before: avoid; break-inside: avoid; page-break-inside: avoid; }
          .end-matter .footer-signature { margin-top: 8px; padding-top: 6px; font-size: 8.5px; }
        }
        .header-container {
          border-bottom: 3px double #4f46e5;
          padding-bottom: 16px;
          margin-bottom: 30px;
        }
        .platform-label {
          font-size: 10px;
          text-transform: uppercase;
          font-weight: 800;
          letter-spacing: 0.1em;
          color: #4f46e5;
        }
        .title-main {
          font-family: 'Playfair Display', serif;
          font-size: 26px;
          font-weight: 700;
          color: #0f172a;
          margin: 5px 0 10px 0;
        }
        .meta-bar {
          display: flex;
          gap: 15px;
          font-size: 11px;
          color: #64748b;
          font-weight: 500;
          margin-bottom: 10px;
        }
        .badge-cat {
          background-color: #f0fdf4;
          color: #15803d;
          padding: 2px 8px;
          border-radius: 4px;
          font-weight: bold;
        }
        .section-card {
          border: 1px solid #e2e8f0;
          border-radius: 12px;
          padding: 24px;
          margin-bottom: 24px;
          background-color: #fff;
          /* A section taller than one page must be allowed to flow; "avoid" here pushed long
             sections to the next page and left blank pages. Findings, rows and headings below
             stay unbroken instead. */
          page-break-inside: auto;
        }
        .data-table tr { page-break-inside: avoid; }
        ${reportSectionPrintStyle(".section-title")}
        .section-title {
          font-size: 15px;
          font-weight: 800;
          margin-bottom: 16px;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .body-text {
          font-size: 13.5px;
          color: #334155;
          white-space: pre-line;
          text-align: justify;
        }

        /* Progress Bar style */
        .score-bar-bg {
          background-color: #e2e8f0;
          border-radius: 9999px;
          height: 12px;
          width: 250px;
          overflow: hidden;
          margin-top: 5px;
        }
        .score-bar-fill {
          height: 100%;
          border-radius: 9999px;
        }

        /* Q&A styled bubbles */
        .chat-block {
          margin-bottom: 20px;
          padding: 16px;
          border-radius: 12px;
          page-break-inside: avoid;
        }
        .chat-user {
          border: 1px solid #e2e8f0;
          background-color: #f8fafc;
          border-left: 4px solid #6366f1;
        }
        .chat-ai {
          border: 1px solid #e0e7ff;
          background-color: #f5f3ff;
          border-left: 4px solid #8b5cf6;
        }
        .chat-author {
          font-size: 10px;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          color: #4f46e5;
          margin-bottom: 6px;
          display: block;
        }
        .chat-text {
          font-size: 13px;
          color: #1e293b;
          white-space: pre-line;
        }

        /* Threat Red Flags style */
        .threat-flag {
          border: 1px solid #fecaca;
          border-radius: 8px;
          overflow: hidden;
          margin-bottom: 15px;
          page-break-inside: avoid;
        }
        .threat-header {
          padding: 10px 14px;
          font-size: 11px;
          font-weight: bold;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          display: flex;
          justify-content: space-between;
        }
        .threat-CRITICAL { background-color: #fef2f2; color: #991b1b; }
        .threat-WARNING { background-color: #fffbeb; color: #92400e; }
        .threat-NOTICE { background-color: #f0f9ff; color: #0369a1; }
        
        .threat-body {
          padding: 14px;
          background-color: #fff;
          font-size: 13px;
          color: #334155;
        }
        .threat-phrase {
          background-color: #f1f5f9;
          font-family: 'Inter', 'Segoe UI', Arial, sans-serif;
          padding: 4px 8px;
          border-radius: 4px;
          font-weight: bold;
          color: #0f172a;
          margin: 6px 0;
          display: inline-block;
        }
        .threat-action {
          border: 1px dashed #cbd5e1;
          background-color: #fafafa;
          padding: 10px;
          border-radius: 6px;
          margin-top: 10px;
          font-size: 12.5px;
        }

        table.data-table {
          width: 100%;
          border-collapse: collapse;
          margin-top: 10px;
          margin-bottom: 25px;
          font-size: 12px;
        }
        table.data-table th {
          background-color: #f8fafc;
          border: 1px solid #cbd5e1;
          font-weight: bold;
          text-align: left;
          padding: 8px;
          color: #0f172a;
          text-transform: uppercase;
          letter-spacing: 0.02em;
        }
        table.data-table td {
          border: 1px solid #cbd5e1;
          padding: 8px;
          vertical-align: top;
          color: #334155;
        }
        .bullet-list {
          padding-left: 20px;
          margin: 0;
        }
        .bullet-list li {
          margin-bottom: 6px;
          font-size: 13px;
        }
        .legal-notice {
          background-color: #fafaf9;
          border: 1px solid #e7e5e4;
          padding: 16px;
          border-radius: 8px;
          font-size: 11px;
          color: #57534e;
          margin-top: 40px;
          line-height: 1.5;
          text-align: justify;
          page-break-inside: avoid;
        }
        .footer-signature {
          font-size: 10px;
          color: #94a3b8;
          text-align: center;
          margin-top: 30px;
          border-top: 1px solid #f1f5f9;
          padding-top: 15px;
        }
      </style>
    `;

    if (activeTab === "rag-chat") {
      title = "CYFSA RAG Agent - Case Consultation Transcript";
      bodyContent = `
        <div class="header-container">
          <span class="platform-label">CYFSA Navigator • Case Education Library</span>
          <h1 class="title-main">RAG Multi-File Case Consultation Transcript</h1>
          <div class="meta-bar">
            System Agent: <strong>Claude 3.5 Sonnet RAG</strong>
            • Active Case Vault Size: <strong>${organizedFiles.length} files organized</strong>
            • Statute entries in this report were not checked against the official text
          </div>
        </div>

        <div class="section-card">
          <h3 class="section-title">Consultation Session Log</h3>
          <div style="margin-top: 15px;">
            ${redactionEnabled ? "<p>The consultation transcript is not included in a redacted copy.</p>" : ragChatMessages.map(msg => {
              const author = msg.sender === "user" ? "Client (Parent)" : "CYFSA AI Statutory Assistant";
              // Escape first, then apply the bold/citation markup so the <strong>/<span> tags
              // this intentionally inserts don't themselves get escaped away.
              const rawFormattedText = escapeHtml(msg.text)
                .replace(/\*\*(.*?)\*\//g, '<strong>$1</strong>')
                .replace(/\[Source:\s*(.*?)\]/g, '<span>[$1]</span>');
              return `
                <div class="chat-block ${msg.sender === "user" ? "chat-user" : "chat-ai"}">
                  <span class="chat-author">${escapeHtml(author)} • ${escapeHtml(msg.timestamp)}</span>
                  <div class="chat-text">${rawFormattedText}</div>
                  ${msg.citations && msg.citations.length > 0 ? `
                    <div style="margin-top: 12px; font-size: 10.5px; border-top: 1px solid rgba(0,0,0,0.06); padding-top: 8px; color: #4f46e5;">
                      <strong>Sources referenced during dynamic search retrieval:</strong>
                      ${msg.citations.map(cit => `<code>${escapeHtml(cit.name)}</code> (${escapeHtml(cit.category)})`).join(", ")}
                    </div>
                  ` : ""}
                </div>
              `;
            }).join("")}
        </div>
        </div>

        <div class="section-card">
          <h3 class="section-title">Statute Links (check against e-Laws)</h3>
          <p style="font-size:12px; color:#475569; margin-bottom:12px;">Only provisions whose text this app has checked against the bundled CYFSA text are listed. Check the current text on e-Laws before relying on it:</p>
          <ul class="bullet-list" style="font-size:12.5px;">
            ${Object.values(BUNDLED_STATUTE_ENTRIES).map((entry) => `<li><strong>${entry.citation} (${entry.heading}):</strong> <a href="${STATUTE_ROOT_URL}" target="_blank" style="color:#4f46e5; text-decoration:underline;">${STATUTE_ROOT_URL}</a></li>`).join("\n            ")}
          </ul>
        </div>
      `;
    } else if (activeTab === "organizer" && reportMode === "deep" && deepReport) {
      const fullHtml = renderForensicReportHtml(deepReport, {
        fileName: displayFileName,
        redactionEnabled,
        audienceMode: "full"
      });
      printWindow.document.write(fullHtml);
      printWindow.document.close();
      finishPrintWindow(printWindow);
      return;
    } else if (activeTab === "organizer" && reportForExport) {
      title = `Admissibility Audit - ${escapeHtml(reportForExport.documentTitle || displayFileName || "Report")}`;
      const evidenceIndex = reportForExport.evidenceStrengthIndex || {
        score: null,
        components: {},
        limitations: "Evidence Strength Index data was not present in this report. Re-run the analysis with the current analyzer."
      };

      const evidenceScored = isScored(evidenceIndex.score);
      const evidenceScore = evidenceScored ? Number(evidenceIndex.score) : 0;
      const evidenceScoreColor =
        evidenceScore >= 80 ? "#16a34a" :
        evidenceScore >= 50 ? "#d97706" :
        "#dc2626";

      const completenessScored = isScored(reportForExport.completenessScore);
      const completenessScore = completenessScored ? Number(reportForExport.completenessScore) : 0;
      const components = evidenceIndex.components || {};

      const evidenceComponents = [
        ["firsthandKnowledge", "Firsthand Knowledge", 20],
        ["sourceReliability", "Source Reliability", 15],
        ["corroboration", "Corroboration", 15],
        ["documentarySupport", "Documentary Support", 15],
        ["internalConsistency", "Internal Consistency", 10],
        ["contradictoryEvidenceHandling", "Contradictory Evidence Handling", 10],
        ["legalAuthorityVerification", "Legal Authority Verification", 10],
        ["proceduralDocumentation", "Procedural Documentation", 5]
      ];

      bodyContent = `
        <div class="header-container">
          <span class="platform-label">CYFSA Navigator • Evidence strength audit</span>
          <h1 class="title-main">File Analysis & Evidence Strength Report</h1>

          <div class="meta-bar">
            Document Checked:
            <strong>${escapeHtml(reportForExport.documentTitle || displayFileName || "Not stated in the document")}</strong>
            • Type:
            <strong>${escapeHtml(reportForExport.documentType || "Not stated in the document")}</strong>
            • Date of Audit:
            <strong>${escapeHtml(redactionEnabled ? "[removed]" : reportForExport.analysisDate || "Not recorded")}</strong>
          </div>
        </div>

        ${reportForExport.fileSummary ? `
          <div class="section-card">
            <h3 class="section-title">Document Summary</h3>
            <p style="margin:6px 0 0; white-space:pre-wrap;">${escapeHtml(String(reportForExport.fileSummary))}</p>
          </div>
        ` : ""}

        <div class="section-card">
          <h3 class="section-title">Educational Evidence Strength Summary</h3>

          <div style="display:flex; gap:40px; align-items:center; margin-top:10px; flex-wrap:wrap;">
            <div>
              <span style="font-size:13px; color:#475569; font-weight:bold; text-transform:uppercase;">
                Evidence Strength Index
              </span>

              <div style="font-size:32px; font-weight:800; color:${evidenceScoreColor}; margin-top:5px;">
                ${evidenceScored ? `${evidenceScore}
                <span style="font-size:16px; color:#94a3b8; font-weight:normal;">/ 100</span>` : `<span style="font-size:18px; color:#64748b;">Not scored</span>`}
              </div>
            </div>

            <div style="flex:1; min-width:260px;">
              <div class="score-bar-bg">
                <div
                  class="score-bar-fill"
                  style="width:${Math.max(0, Math.min(100, evidenceScore))}%; background-color:${evidenceScoreColor};"
                ></div>
              </div>

              <p style="font-size:11px; color:#64748b; margin-top:8px; max-width:500px;">
                Educational heuristic assessing the strength of evidence documented in this file.
                It is not a legal admissibility ruling, does not determine the truth of allegations,
                and does not determine the legal merits of the case.
              </p>
            </div>
          </div>

          <div style="margin-top:24px;">
            <h4 style="font-size:14px; font-weight:800; color:#334155; margin-bottom:12px;">
              Evidence Strength Components
            </h4>

            <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:10px;">
              ${evidenceComponents.map(([key, label, max]) => {
                const component = components[key] || {};
                const value = isScored(component.score) ? `${Number(component.score)}/${max}` : "Not scored";

                return `
                  <div style="border:1px solid #e2e8f0; border-radius:8px; padding:10px; background:#f8fafc;">
                    <div style="display:flex; justify-content:space-between; gap:10px;">
                      <strong style="font-size:12px; color:#334155;">${label}</strong>
                      <span style="font-size:12px; font-weight:800; color:#475569;">
                        ${value}
                      </span>
                    </div>

                    <div style="font-size:11px; color:#64748b; margin-top:5px;">
                      ${escapeHtml(component.explanation || "No component explanation was returned.")}
                    </div>
                  </div>
                `;
              }).join("")}
            </div>
          </div>

          <div style="margin-top:20px; padding:12px; background:#f8fafc; border-radius:8px;">
            <strong style="font-size:12px; color:#334155;">
              Information Completeness:
            </strong>

            <span style="font-size:12px; color:#475569;">
              ${completenessScored ? `${completenessScore}/100` : "Not scored"}
            </span>

            <div style="font-size:11px; color:#64748b; margin-top:4px;">
              Measures how much relevant information is contained in the reviewed document.
              It is separate from the Evidence Strength Index and is not an admissibility
              or legal-merits score.
            </div>
          </div>

          ${evidenceIndex.limitations ? `
            <div style="margin-top:12px; font-size:11px; color:#64748b;">
              <strong>Limitation:</strong> ${escapeHtml(evidenceIndex.limitations)}
            </div>
          ` : ""}
        </div>

        ${reportForExport.redFlags && reportForExport.redFlags.length > 0 ? `
          <div class="section-card">
            <h3 class="section-title">Hearsay & Subjective Opinion Red Flags</h3>
            <p style="font-size: 12.5px; color: #64748b; margin-bottom: 15px;">
              The following assertions or opinions extracted from this file carry an inherent risk of being unsworn out-of-court narratives. Direct parental counters are compiled inline to assist your counsel.
            </p>
            <div style="margin-top: 10px;">
              ${reportForExport.redFlags.map(rf => {
                // Severity drives a CSS class (threat-CRITICAL/WARNING/NOTICE) as well as
                // display text — whitelist it for the class so an unexpected AI-returned
                // value can't be used to break out of the class attribute.
                const knownSeverity = ["CRITICAL", "WARNING", "NOTICE"].includes(rf.severity) ? rf.severity : "WARNING";
                return `
                <div class="threat-flag">
                  <div class="threat-header threat-${knownSeverity}">
                    <span>${escapeHtml(rf.category || 'Red Flag')} [${escapeHtml(rf.severity || 'WARNING')}]</span>
                    <strong>${escapeHtml(rf.legalReference || '')}</strong>
                  </div>
                  <div class="threat-body">
                    <strong>Quote Detected in File:</strong><br/>
                    <div class="threat-phrase">"${escapeHtml(rf.phraseDetected)}"</div>
                    <div style="font-size:11px; color:${QUOTE_DISPLAY[effectiveQuoteStatus(rf)].verified ? "#047857" : "#92400e"}; margin-top:4px;">${escapeHtml(QUOTE_DISPLAY[effectiveQuoteStatus(rf)].label)}${rf.quoteLocation?.page ? ` (page ${escapeHtml(String(rf.quoteLocation.page))})` : ""}</div>
                    ${rf.verificationNote ? `<div style="font-size:11px; color:#92400e; margin-top:4px;">${escapeHtml(rf.verificationNote)}</div>` : ""}
                    ${rf.classificationCaveat ? `<div style="font-size:11px; color:#92400e; margin-top:4px;">${escapeHtml(rf.classificationCaveat)}</div>` : ""}
                    ${rf.forensicVerification ? `<div style="font-size:11px; color:#334155; margin-top:4px;"><strong>Independent second review: ${escapeHtml(rf.forensicVerification.verdict)}</strong>${rf.forensicVerification.note ? ` - ${escapeHtml(rf.forensicVerification.note)}` : ""}</div>` : ""}
                    <br/><br/>
                    <strong>Educational Advisory:</strong> ${escapeHtml(rf.explanation)}<br/><br/>
                    <strong>Verification Requirement:</strong> ${escapeHtml(rf.verifyRequirement)}
                    ${rf.parentActionStep ? `
                      <div class="threat-action">
                        <strong>🛡️ Self-Defense Counter-Action Step:</strong><br/>
                        ${escapeHtml(rf.parentActionStep)}
                      </div>
                    ` : ""}
                  </div>
                </div>
              `;
              }).join("")}
            </div>
          </div>
        ` : ""}

        ${reportForExport.forensicVerification ? `
          <div class="section-card">
            <h3 class="section-title">Independent second review</h3>
            <p style="font-size:12px; color:#334155;">
              ${isSecondReviewComplete(reportForExport.forensicVerification)
                ? `Completed: ${reportForExport.forensicVerification.checkedFindings ?? 0} findings checked against the document by a second model. ${escapeHtml(reportForExport.forensicVerification.overallAssessment || "")}`
                : escapeHtml(reportForExport.forensicVerification.reason || "Not completed. The findings were not second-reviewed.")}
            </p>
          </div>
        ` : ""}

        ${reportForExport.chronology && reportForExport.chronology.length > 0 ? `
          <div class="section-card">
            <h3 class="section-title">Chronology (as stated in the document)</h3>
            <table class="data-table">
              <thead><tr><th style="width:18%">Date</th><th>Event</th><th style="width:14%">Evidence</th><th style="width:18%">Source</th></tr></thead>
              <tbody>
                ${reportForExport.chronology.map(e => `<tr><td>${escapeHtml(e.date)}</td><td>${escapeHtml(e.event)}</td><td>${escapeHtml(evidenceLabel(e.evidenceClassification))}</td><td>${escapeHtml(e.locationInDocument || "")}</td></tr>`).join("")}
              </tbody>
            </table>
          </div>
        ` : ""}

        ${reportForExport.contradictions && reportForExport.contradictions.length > 0 ? `
          <div class="section-card">
            <h3 class="section-title">Internal contradictions</h3>
            ${reportForExport.contradictions.map(c => `<p style="font-size:12px; margin:0 0 8px;">${escapeHtml(c.description)}${c.locations && c.locations.length ? ` <span style="color:#64748b;">(${escapeHtml(c.locations.join("; "))})</span>` : ""}${c.significance ? `<br/><span style="color:#475569;">${escapeHtml(c.significance)}</span>` : ""}</p>`).join("")}
          </div>
        ` : ""}

        ${reportForExport.thresholdAnalysis && reportForExport.thresholdAnalysis.length > 0 ? `
          <div class="section-card">
            <h3 class="section-title">Statutory Protection Threshold Appraisals</h3>
            <table class="data-table">
              <thead>
                <tr>
                  <th style="width: 30%">Apprehension Threshold Rule</th>
                  <th style="width: 15%">Analyzer preliminary read (not a legal finding)</th>
                  <th style="width: 35%">Fact-Centered Appraisal</th>
                  <th style="width: 20%">Source law Authority</th>
                </tr>
              </thead>
              <tbody>
                ${reportForExport.thresholdAnalysis.map(th => `
                  <tr>
                    <td><strong>${escapeHtml(th.thresholdChecked)}</strong></td>
                    <td>
                      <span style="font-weight: bold; color: ${th.isMet === 'Yes' ? '#991b1b' : th.isMet === 'No' ? '#166534' : '#92400e'}">
                        ${escapeHtml(th.isMet)}
                      </span>
                    </td>
                    <td>${escapeHtml(th.reasoning)}</td>
                    <td><font color="#4f46e5"><code>${escapeHtml(th.primarySourceLaw)}</code></font></td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : ""}

        ${reportForExport.proceduralTimelineViolations && reportForExport.proceduralTimelineViolations.length > 0 ? `
          <div class="section-card">
            <h3 class="section-title">Statutory Timelines & Procedural Violations</h3>
            <table class="data-table">
              <thead>
                <tr>
                  <th style="width: 25%">Timeline / Rule Checked</th>
                  <th style="width: 25%">File Claim / Entry Asserted</th>
                  <th style="width: 30%">Statutory Evaluation</th>
                  <th style="width: 20%">Ontario e-Laws Citation</th>
                </tr>
              </thead>
              <tbody>
                ${reportForExport.proceduralTimelineViolations.map(vi => `
                  <tr>
                    <td><strong>${escapeHtml(vi.timelineRule)}</strong></td>
                    <td>${escapeHtml(vi.documentAssertion)}</td>
                    <td>
                      ${escapeHtml(vi.evaluation)}
                      ${vi.parentActionStep ? `<br/><br/><span style="color:#b45309; font-size:11px; font-weight:bold;">🛡️ Parent Action: ${escapeHtml(vi.parentActionStep)}</span>` : ""}
                    </td>
                    <td><font color="#4f46e5"><code>${escapeHtml(vi.citation)}</code></font></td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : ""}

        ${reportForExport.charterAndHumanRightsIssues && reportForExport.charterAndHumanRightsIssues.length > 0 ? `
          <div class="section-card">
            <h3 class="section-title">Human & Charter Rights Observations</h3>
            <ul class="bullet-list">
              ${reportForExport.charterAndHumanRightsIssues.map(issue => `<li>${escapeHtml(issue)}</li>`).join("")}
            </ul>
          </div>
        ` : ""}

        <div class="section-card">
          <h3 class="section-title">Practical Verification & Next Steps Guide</h3>
          ${![reportForExport.whatToVerify, reportForExport.whatToAskALawyer, reportForExport.whatIsMissing].some(list => Array.isArray(list) && list.length > 0) ? `
            <p style="color:#64748b;">Not stated in the document.</p>
          ` : ""}
          ${reportForExport.whatToVerify && reportForExport.whatToVerify.length > 0 ? `
            <div style="margin-bottom: 15px;">
              <strong style="font-size: 13px; color: #0f172a;">Information to Verify & Double-Check:</strong>
              <ul class="bullet-list" style="margin-top: 5px;">
                ${reportForExport.whatToVerify.map(item => `<li>${escapeHtml(item)}</li>`).join("")}
              </ul>
            </div>
          ` : ""}

          ${reportForExport.whatToAskALawyer && reportForExport.whatToAskALawyer.length > 0 ? `
            <div style="margin-bottom: 15px; border-top: 1px solid #f1f5f9; padding-top: 15px;">
              <strong style="font-size: 13px; color: #4338ca;">Specific Questions for Your Retained Lawyer:</strong>
              <ul class="bullet-list" style="margin-top: 5px; color: #4338ca;">
                ${reportForExport.whatToAskALawyer.map(item => `<li>${escapeHtml(item)}</li>`).join("")}
              </ul>
            </div>
          ` : ""}

          ${reportForExport.whatIsMissing && reportForExport.whatIsMissing.length > 0 ? `
            <div style="border-top: 1px solid #f1f5f9; padding-top: 15px;">
              <strong style="font-size: 13px; color: #b45309;">Inconsistencies or Missing Casework Elements:</strong>
              <ul class="bullet-list" style="margin-top: 5px; color: #78350f;">
                ${reportForExport.whatIsMissing.map(item => `<li>${escapeHtml(item)}</li>`).join("")}
              </ul>
            </div>
          ` : ""}
        </div>
      `;
    } else {
      title = "Case File Index & Organized Cabinet Repository";
      bodyContent = `
        <div class="header-container">
          <span class="platform-label">CYFSA Navigator • digital vault</span>
          <h1 class="title-main">Organized Case Files Cabinet Directory</h1>
          <div class="meta-bar">
            Jurisdiction: Ontario Court of Justice, Canada
            • Total Cabinet Items: <strong>${organizedFiles.length} folders mapped</strong>
            • Session Secure Status: Active
          </div>
        </div>

        <div class="section-card">
          <h3 class="section-title">Document Repository Index</h3>
          <p style="font-size:12.5px; color:#475569; margin-bottom:15px;">The following catalog groups and archives parent-retained documents and affidavits in a structured, litigation-safe sequence.</p>
          
          <table class="data-table">
            <thead>
              <tr>
                <th>Folder Directory Class</th>
                <th>File Document name</th>
                <th>File Size</th>
                <th>Audit Status</th>
                <th>Date Stacked</th>
              </tr>
            </thead>
            <tbody>
              ${organizedFiles.map((f, fileIndex) => `
                <tr>
                  <td><strong>${escapeHtml(f.category)}</strong></td>
                  <td><code>${escapeHtml(redactionEnabled ? `Document ${fileIndex + 1}` : f.name)}</code></td>
                  <td>${(f.size / 1024).toFixed(1)} KB</td>
                  <td>
                    <span style="font-weight: bold; color: ${f.analysisStatus === 'completed' ? '#166534' : f.analysisStatus === 'analyzing' ? '#2563eb' : '#64748b'}">
                      ${escapeHtml(f.analysisStatus.toUpperCase())}
                    </span>
                  </td>
                  <td>${escapeHtml(redactionEnabled ? "[removed]" : f.uploadedAt)}</td>
                </tr>
              `).join("")}
              ${organizedFiles.length === 0 ? `<tr><td colspan="5" style="text-align: center; color: #64748b;">No documents uploaded to case file cabinet yet.</td></tr>` : ""}
            </tbody>
          </table>
        </div>
      `;
    }

    // Every redacted copy states that it is not guaranteed to be anonymous, whichever report is printed.
    const redactionNotice = redactionEnabled ? `<p class="redaction-notice" style="font-size:11px; color:#92400e; border:1px solid #fcd34d; padding:8px; border-radius:6px;">${escapeHtml(REDACTED_COPY_NOTICE)}</p>` : "";
    const includeReportStamp = activeTab === "organizer" && Boolean(reportForExport);
    const htmlContent = `
      <html>
        <head>
          <title>${escapeHtml(title)} - CYFSA Navigator PDF Suite</title>
          ${sharedStyle}
          ${includeReportStamp ? `<style>${reportStampPrintStyles}</style>` : ""}
        </head>
        <body>
          <button class="no-print-btn" data-print-button>Print / Save as PDF</button>

          ${redactionNotice}
          ${bodyContent}

          <div class="end-matter">
            <div class="legal-notice">
              <strong>MANDATORY LEGAL EDUCATIONAL STATEMENT:</strong> This document is generated for informational/educational objectives only under secondary statutory guidelines of the Child, Youth and Family Services Act (CYFSA) S.O. 2017, Chapter 14. This does not represent formal counsel or legal aid representations. Please immediately secure local, verified counsel from the Law Society of Ontario or Legal Aid Ontario to represent your case before the Court.
            </div>

            <div class="footer-signature">
              Statute entries in this report were not checked against the official text. Confirm them on e-Laws or with counsel. • Saved dynamically via OPA PDF Legal Desk.
            </div>
          </div>
        </body>
      </html>
    `;

    printWindow.document.write(htmlContent);
    printWindow.document.close();
    finishPrintWindow(printWindow);
  };

  // Mount file select trigger shortcut to window scope
  useEffect(() => {
    (window as any).highlightCaseFile = (fileName: string) => {
      const match = organizedFiles.find(f => f.name.toLowerCase() === fileName.trim().toLowerCase());
      if (match) {
        setSelectedFileId(match.id);
        setSelectedReport(match.analysisReport || null);
        setActiveTab("organizer");
        // Quick visual scrolling element
        const docElem = document.getElementById(`file-item-${match.id}`);
        if (docElem) {
          docElem.scrollIntoView({ behavior: 'smooth', block: 'center' });
          docElem.classList.add("ring-2", "ring-brand-500");
          setTimeout(() => docElem.classList.remove("ring-2", "ring-brand-500"), 2000);
        }
      }
    };
  }, []);

  const activeSelectedFile = organizedFiles.find(f => f.id === selectedFileId);

  const hasTerminalFailure = Boolean(
    singleAnalysisError ||
    activeSelectedFile?.analysisStatus === "failed" ||
    analyzerState === "ERROR"
  );
  const isActivelyAnalyzing = !hasTerminalFailure && Boolean(
    activeSelectedFile?.analysisStatus === "analyzing" ||
    isSingleAnalyzing ||
    isRecoveringJob
  );

  const currentQuickReport = activeSelectedFile
    ? (quickReviewSnapshots[activeSelectedFile.id] || (!isReportForensic(activeSelectedFile.analysisReport) ? activeSelectedFile.analysisReport : null))
    : null;
  const currentDeepReport = activeSelectedFile
    ? (deepScanReports[activeSelectedFile.id] || (isReportForensic(activeSelectedFile.analysisReport) ? activeSelectedFile.analysisReport : null))
    : null;
  const checkExistingDeepScan = Boolean(activeSelectedFile && hasSavedDeepScanJob(activeSelectedFile.id));
  const deepScanActionLabel = checkExistingDeepScan ? "Check existing scan" : "Run Deep Scan";

  const displayedReport = (activeReportMode === "deep" && currentDeepReport)
    ? currentDeepReport
    : (currentQuickReport || currentDeepReport || selectedReport);

  const briefExportOptions = {
    fileName: activeSelectedFile?.name,
    analyzerLabel: activeReportMode === "deep" && currentDeepReport ? "Forensic Deep Scan" : "Quick Document Review",
  };

  const reportSegments = useMemo<NarrationSegment[]>(() => {
    return displayedReport ? extractReportSegments(displayedReport) : [];
  }, [displayedReport]);

  const getReportSegment = useCallback((id: string): NarrationSegment | null => {
    return reportSegments.find(s => s.id === id) || null;
  }, [reportSegments]);

  // Group files count by category for rendering directories
  const categoriesList: OrganizedFile["category"][] = [
    "CAS Correspondence",
    "Court Filings",
    "Evidence & Loggers",
    "Children Services",
    "Parenting Identity"
  ];

  return (
    <div className="space-y-3 w-full max-w-full overflow-x-hidden break-words font-sans analyzer-reading-workspace" id="document-analyzer-tab">
      {import.meta.env.VITE_ANALYZER_TEMP_RETENTION_ENABLED === 'true' && (
        <p className="rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
          Save or download your report after the scan. Temporary server copies are scheduled for deletion after the recovery window;
          new Case Workspace files stay in this browser. <a href="/privacy" className="underline">Read the privacy notice</a>.
        </p>
      )}
      {import.meta.env.DEV && legacyWorkspaceFixtureEnabled() ? <CaseReportRestore /> : <LocalCaseDocuments compact />}
      
      <FinalCaseAssessment redactionEnabled={redactionEnabled} />
      {/* Platform Sub-Header Banner */}
      {/* Title and introduction on their own full-width row, controls below. Side by side, the controls (four groups)
          took their full width and squeezed the introduction into a ~120 px column at every desktop width. */}
      <div className="flex flex-col gap-4 border-b border-gray-100 pb-4">
        <div className="text-left min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2.5 py-1 bg-brand-900 text-white rounded-lg text-xs font-sans font-bold tracking-wider uppercase flex items-center gap-1 shadow-xs">
              <Library className="w-3.5 h-3.5" /> Your case documents
            </span>
            <span className="px-2.5 py-1 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg text-xs font-sans font-bold uppercase tracking-wider">
              Document review in progress
            </span>
            {creditBalance && (
              creditBalance.isAdminEntitled ? (
                <span className="px-2.5 py-1 bg-purple-50 border border-purple-200 text-purple-800 rounded-lg text-xs font-sans font-bold uppercase tracking-wider flex items-center gap-1" id="credit-status-pill">
                  <CheckCircle className="w-3.5 h-3.5 text-purple-600" />
                  Admin Testing Entitlement: Unlimited Analyses
                </span>
              ) : creditBalance.isSuspended ? (
                <span className="px-2.5 py-1 bg-red-100 border border-red-300 text-red-900 rounded-lg text-xs font-sans font-bold uppercase tracking-wider flex items-center gap-1" id="credit-status-pill">
                  <AlertTriangle className="w-3.5 h-3.5 text-red-600" /> Account Suspended
                </span>
              ) : creditBalance.creditsRemaining !== null && creditBalance.creditsRemaining <= 0 ? (
                <div className="flex items-center gap-1.5" id="credit-status-pill">
                  <span className="px-2.5 py-1 bg-amber-100 border border-amber-300 text-amber-900 rounded-lg text-xs font-sans font-bold uppercase tracking-wider flex items-center gap-1">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600" /> 0 Analyses Remaining
                  </span>
                  <button
                    onClick={() => setLocation("/pricing")}
                    className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-sans font-bold tracking-wider uppercase shadow-xs flex items-center gap-1 cursor-pointer transition-colors"
                    title="Purchase additional analyses"
                  >
                    Purchase More <ArrowRight className="w-3 h-3" />
                  </button>
                </div>
              ) : (
                <span className="px-2.5 py-1 bg-indigo-50 border border-indigo-200 text-indigo-800 rounded-lg text-xs font-sans font-bold uppercase tracking-wider flex items-center gap-1" id="credit-status-pill">
                  <CheckCircle className="w-3.5 h-3.5 text-indigo-600" />
                  {creditPillLabel(creditBalance)}
                </span>
              )
            )}
          </div>
          <h2 className="font-display text-2xl font-bold text-gray-900 mt-2">Ontario Child Welfare File Organizer & Case Assistant</h2>
          <p className="text-sm text-slate-600 mt-1 max-w-3xl leading-relaxed">
            Manage text logs, school journals, and CAS documents. Upload up to 15 files at a time to quick-analyze, then perform a deep scan on each to see if crucial evidence is missing. You can query your files instantly using the Case Assistant.
          </p>
        </div>

                {/* Action tabs switcher & Session persistence */}
        <div className="flex flex-wrap gap-3 items-stretch sm:items-center min-w-0">
          {/* Analysis Mode Selector */}
          <div className="flex min-w-0 max-w-full items-center gap-2 bg-slate-100 rounded-xl p-1.5 border border-slate-200">
            <span className="text-[10px] text-slate-600 font-sans pl-1 shrink-0 flex items-center gap-1 font-bold uppercase tracking-wider">
              Analysis Mode
            </span>
            <select
              value={analysisMode}
              onChange={(e) => {
                const nextMode = e.target.value as "fast" | "full";
                setAnalysisMode(nextMode);
                setClaudeModel(nextMode === "full" ? "claude-3-opus-20240229" : "claude-sonnet-5");
              }}
              className="min-w-0 max-w-full truncate text-[10px] font-sans bg-white border border-slate-200 rounded px-2 py-1 outline-none text-slate-700 cursor-pointer hover:border-brand-300 transition-colors font-medium"
              aria-label="Analysis Mode"
            >
              <option value="fast">Quick Document Review (Core Audit)</option>
              <option value="full">Forensic In-Depth (Full Dual-Pass Audit)</option>
            </select>
          </div>

          {/* Active AI Engine Indicator */}
          <div className="flex items-center gap-1.5 bg-slate-100 rounded-xl px-2.5 py-1.5 border border-slate-200">
            <span className="text-[10px] text-slate-600 font-sans shrink-0 font-bold uppercase tracking-wider">
              AI Engine
            </span>
            {analysisMode === "full" ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-purple-100 text-purple-800 text-[10px] font-sans font-bold tracking-tight border border-purple-200" title="Claude Opus forensic reasoning engine (16,000 token dual-pass audit)">
                <ShieldAlert className="w-3 h-3 text-purple-700" />
                Claude Opus (Forensic)
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-100 text-blue-800 text-[10px] font-sans font-bold tracking-tight border border-blue-200" title="Claude Sonnet rapid review engine (8,000 token single-pass audit)">
                <Sparkles className="w-3 h-3 text-blue-700" />
                Claude Sonnet (Quick Review)
              </span>
            )}
          </div>
          
          {/* Active Session status & manual save controller */}
          <div className="flex flex-wrap items-center gap-2 bg-slate-100 rounded-xl p-1.5 border border-slate-200">
            <span className="text-[10px] text-slate-600 font-sans pl-1 shrink-0 flex items-center gap-1">
              <span className={`w-1.5 h-1.5 rounded-full ${saveStatus ? "bg-brand-500 animate-bounce" : "bg-emerald-500 animate-pulse"}`} />
              {saveStatus ? saveStatus : "Auto-saved"}
            </span>

            <button
              onClick={saveProgress}
              className="px-2 py-1 bg-white hover:bg-slate-50 text-slate-700 font-sans font-bold text-[10px] rounded mr-1 cursor-pointer border border-slate-200 uppercase tracking-wide flex items-center gap-1 transition-all hover:shadow-2xs whitespace-nowrap"
              title="Save all changes securely to browser storage"
            >
              <Save className="w-3 h-3 text-brand-600" />
              Save Progress
            </button>

            <button
              onClick={exportSummaryLog}
              className="px-2 py-1 bg-white hover:bg-slate-50 text-slate-700 font-sans font-bold text-[10px] rounded mr-1 cursor-pointer border border-slate-200 uppercase tracking-wide flex items-center gap-1 transition-all hover:shadow-2xs whitespace-nowrap"
              title="Export a summary log of all analyzed documents and chat history as a chronological text report"
            >
              <Download className="w-3 h-3 text-brand-600" />
              Export Summary Log
            </button>

            <button
              type="button"
              id="start-new-analysis-btn"
              onClick={() => {
                const running = isSingleAnalyzing || isBulkAnalyzing;
                if (running) {
                  setConfirmModal({
                    message: "Stop waiting on the current analysis?",
                    description: "The server keeps working on it. Reopen this page later to see the result. Your documents and saved reports are kept.",
                    onConfirm: () => startNewAnalysis(),
                  });
                } else {
                  startNewAnalysis();
                }
              }}
              className="px-2 py-1 bg-white hover:bg-slate-50 text-slate-700 font-sans font-bold text-[10px] rounded mr-1 cursor-pointer border border-slate-200 uppercase tracking-wide flex items-center gap-1 transition-all hover:shadow-2xs whitespace-nowrap"
              title="Clears the report on screen and any stale progress. Documents, saved reports and running server jobs are not deleted."
            >
              <Sparkles className="w-3 h-3 text-brand-600" />
              Start New Analysis
            </button>

            <button
              onClick={() => {
                setConfirmModal({
                  message: "Clear your saved session?",
                  description: "This will wipe all custom uploaded files, analysis reports, and chat history. This action cannot be undone.",
                  onConfirm: () => {
                    resetAll();
                  }
                });
              }}
              className="px-2 py-1 bg-white hover:bg-slate-50 text-slate-700 font-sans font-bold text-[10px] rounded mr-1 cursor-pointer border border-slate-200 uppercase tracking-wide flex items-center gap-1 transition-all hover:shadow-2xs whitespace-nowrap"
              title="Wipe full stored cache"
              id="wipe-session-btn"
            >
              <Trash2 className="w-3 h-3 text-brand-600" />
              Reset Case Workspace
            </button>
          </div>

          <div className="flex flex-wrap p-1 bg-[#f1f5f9] rounded-xl">
            <button 
              type="button"
              onClick={() => setActiveTab("organizer")}
              className={`px-4 py-2 font-display font-semibold text-xs rounded-lg transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                activeTab === "organizer" 
                  ? "bg-white text-gray-900 shadow-xs" 
                  : "text-slate-600 hover:text-gray-900"
              }`}
            >
              <Folder className="w-3.5 h-3.5 shrink-0" /> Case Organizer & Audits
            </button>
            <button 
              type="button"
              onClick={() => setActiveTab("rag-chat")}
              className={`px-4 py-2 font-display font-semibold text-xs rounded-lg transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                activeTab === "rag-chat" 
                  ? "bg-white text-gray-900 shadow-xs" 
                  : "text-slate-600 hover:text-gray-900"
              }`}
            >
              <MessageSquare className="w-3.5 h-3.5 shrink-0" /> Multi-File Case Chat
            </button>
            <button 
              type="button"
              onClick={() => setActiveTab("saved-briefs")}
              className={`px-4 py-2 font-display font-semibold text-xs rounded-lg transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                activeTab === "saved-briefs" 
                  ? "bg-white text-gray-900 shadow-xs" 
                  : "text-slate-600 hover:text-gray-900"
              }`}
              id="saved-briefs-tab"
            >
              <Briefcase className="w-3.5 h-3.5 shrink-0 text-brand-500" /> Saved Briefs ({savedBriefs.length})
            </button>
          </div>
        </div>
      </div>

      {/* Main workspace display grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 xl:gap-4 items-start" id="case-workspace">
        
        {/* LEFT COLUMN: MULTIPLE FILES UPLOADER & ORGANIZE FOLDERS */}
        <div className="lg:col-span-4 xl:col-span-3 space-y-3 min-w-0" id="organizer-sidebar">
          
          <div className="bg-white rounded-xl border border-gray-100 p-4 space-y-4 text-left shadow-2xs">
            
            {/* Folder Header */}
            <div className="flex justify-between items-center pb-2.5 border-b border-gray-100">
              <div className="flex items-center gap-1.5">
                <FolderOpen className="w-4 h-4 text-brand-900 shrink-0" />
                <h4 className="font-display font-bold text-gray-900 text-sm">Case Folders</h4>
              </div>
              <span className="text-[10px] font-sans bg-slate-100 text-brand-950 px-2.5 py-0.5 rounded-full font-bold border border-slate-200">
                {organizedFiles.length} Cabinet Files
              </span>
            </div>

            {/* Custom Multiple File Drag-Drop & Manual Upload Engine */}
            <div className="space-y-1.5">
              <div
                onClick={() => fileInputRef.current?.click()}
                className="border-2 border-dashed border-gray-100 hover:border-brand-500 rounded-xl p-5 text-center cursor-pointer bg-slate-50 hover:bg-white hover:shadow-xs transition-all relative group"
              >
                <input
                  type="file"
                  multiple
                  ref={fileInputRef}
                  onChange={handleMultipleFilesUpload}
                  accept=".txt,.pdf,.docx,.heic,.heif,image/*,audio/*,.mp3,.wav,.m4a,.webm,.ogg"
                  className="hidden"
                />
                <Upload className="w-8 h-8 text-brand-500 mx-auto mb-2 group-hover:scale-110 transition-transform" />
                <span className="font-display font-semibold text-gray-800 text-xs block">
                  Click to select multiple casework files or audio logs
                </span>
                <span className="text-[10px] text-slate-500 block mt-1">
                  Supports PDF, DOCX, TXT, HEIC/HEIF, Photo, and Audio recordings • Auto-transcribed & Stored in PDF format
                </span>
              </div>
              <PaperDocumentScanner onUpload={enqueueCaseFileUpload} disabled={Boolean(bulkProgress) || organizedFiles.filter(file => !file.id.startsWith("preloaded-")).length >= 20} />
            </div>
              
              {customUploadError && (
                <div key={uploadErrorAttempt} role="alert" className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs rounded-lg font-sans leading-normal flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <div className="flex gap-1.5 items-start">
                    <AlertTriangle className="w-4 h-4 shrink-0 text-rose-500 mt-0.5" />
                    <span>{customUploadError}</span>
                  </div>
                
                </div>
              )}

              {bulkProgress && (
                <div className="p-3 bg-brand-50 border border-brand-200 text-brand-900 text-xs rounded-lg flex items-center gap-2">
                  <div className="w-3.5 h-3.5 border-2 border-brand-500 border-t-transparent animate-spin rounded-full" />
                  <span className="font-sans font-medium">{bulkProgress}</span>
                </div>
              )}

            {/* Directory Category Accordion / List */}
            <div className="space-y-2.5 pt-2">
              {categoriesList.map((catFolder) => {
                const folderFiles = organizedFiles.filter(f => f.category === catFolder);
                const isSelected = activeFolder === catFolder;

                return (
                  <div key={catFolder} className="border border-gray-100 rounded-xl overflow-hidden bg-[#fafafa]/50">
                    <button
                      onClick={() => setActiveFolder(isSelected ? null : catFolder)}
                      className="w-full px-3.5 py-3 hover:bg-slate-50 flex items-center justify-between text-left transition-colors"
                    >
                      <div className="flex items-center gap-2">
                        <Folder className={`w-4.5 h-4.5 shrink-0 ${folderFiles.length > 0 ? "text-brand-800 fill-brand-50" : "text-slate-400"}`} />
                        <span className="text-xs font-semibold text-gray-800">{catFolder}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="text-[10px] font-sans px-2 py-0.5 bg-slate-200/60 rounded-full font-bold text-slate-700">
                          {folderFiles.length}
                        </span>
                        {isSelected ? <ChevronDown className="w-3.5 h-3.5 text-slate-500" /> : <ChevronRight className="w-3.5 h-3.5 text-slate-500" />}
                      </div>
                    </button>

                    {/* Folder file items */}
                    {(isSelected || activeFolder === null) && folderFiles.length > 0 && (
                      <div className="px-3 pb-3 pt-1 space-y-1.5 border-t border-gray-50 bg-white">
                        {folderFiles.map((item) => {
                          const fileActive = selectedFileId === item.id;
                          return (
                            <div
                              id={`file-item-${item.id}`}
                              key={item.id}
                              onClick={() => {
                                selectFileAndAlignMode(item.id, item.analysisReport);
                                // Capture original document text for redaction
                                if (item.content && typeof item.content === 'string') {
                                  // If it's base64 (PDF/image), decode first if possible; otherwise use as-is
                                  try {
                                    const decoded = atob(item.content);
                                    setOriginalDocumentText(decoded.substring(0, 5000)); // First 5000 chars
                                  } catch {
                                    // If not valid base64, treat as plain text
                                    setOriginalDocumentText(item.content.substring(0, 5000));
                                  }
                                } else {
                                  setOriginalDocumentText("");
                                }
                              }}
                              className={`p-2.5 rounded-lg border text-left cursor-pointer transition-all flex items-center justify-between gap-1.5 group select-none ${
                                fileActive 
                                  ? "bg-brand-50/70 border-brand-300 shadow-3xs" 
                                  : "bg-[#f8fafc]/50 hover:bg-slate-50 border-gray-100"
                              }`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                {getFileStatusIcon(item.analysisStatus)}
                                <div className="min-w-0">
                                  <span className="text-xs font-medium text-gray-800 block truncate leading-none">
                                    {item.name}
                                  </span>
                                  <span className="text-[9px] font-sans text-slate-500 block mt-1">
                                    {(item.size / 1024).toFixed(1)} KB • {item.uploadedAt}
                                  </span>
                                </div>
                              </div>

                              <div className="flex items-center gap-1 opacity-80 md:opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteFile(item.id, item.name);
                                  }}
                                  className="p-1 hover:bg-rose-50 text-rose-500 rounded hover:border hover:border-rose-100 transition-colors"
                                  title="Remove from organizer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Quick Helper for basic transparency */}
            <div className="p-3.5 bg-brand-50/50 border border-brand-100 rounded-xl space-y-1 text-xs">
              <span className="font-semibold text-brand-900 block flex items-center gap-1">
                <Scale className="w-3.5 h-3.5 text-brand-800" /> Statutory Organizer Note
              </span>
              <p className="text-[11px] text-brand-800 leading-normal">
                Organizing evidence into sub-folders matches standard Ontario family defense litigation. Keep copies of everything!
              </p>
            </div>

          </div>

          {/* Live Audio Transcription Panel */}
          <div className="border border-brand-100 rounded-xl overflow-hidden bg-brand-50/40 p-3.5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-brand-950">
                <Mic className="w-4 h-4 shrink-0 text-brand-600 animate-pulse" />
                <span className="font-display font-bold text-xs">Record Live Meeting / Conversation</span>
              </div>
              <span className="px-1.5 py-0.5 rounded bg-brand-100 text-brand-800 font-sans text-[8px] font-bold uppercase shrink-0">
                Auto-Analyze
              </span>
            </div>

            {isTranscribing && (
              <div className="flex flex-col items-center justify-center space-y-2 py-6 bg-white/70 border border-brand-100 rounded-xl">
                <Loader2 className="w-6 h-6 text-brand-900 animate-spin" />
                <span className="text-xs font-semibold text-brand-950 animate-pulse text-center">
                  AI Transcribing & Auditing Conversation...
                </span>
                <span className="text-[10px] text-slate-500">
                  This analyzes the speech and imports it into your case folders.
                </span>
              </div>
            )}

            {!isTranscribing && isRecording ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[9px] font-sans text-red-600 font-bold animate-pulse flex items-center gap-1 select-none">
                    <span className="w-2 h-2 rounded-full bg-red-600 animate-ping shrink-0" />
                    RECORDING MEETING: {Math.floor(recordingTime / 60)}:{(recordingTime % 60).toString().padStart(2, '0')}
                  </span>
                  <button
                    onClick={stopRecording}
                    className="px-2.5 py-1 bg-red-600 hover:bg-red-700 text-white rounded text-[10px] font-bold flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <Square className="w-2.5 h-2.5 fill-current shrink-0" />
                    Stop & Transcribe
                  </button>
                </div>

                {/* Waveform simulator */}
                <div className="flex items-end justify-center gap-1 h-6 px-4 py-1 bg-white/50 rounded-lg">
                  <span className="w-1 bg-red-500 rounded-full animate-bounce h-4" style={{ animationDelay: '0.1s', animationDuration: '0.5s' }}></span>
                  <span className="w-1 bg-red-500 rounded-full animate-bounce h-2" style={{ animationDelay: '0.3s', animationDuration: '0.7s' }}></span>
                  <span className="w-1 bg-red-500 rounded-full animate-bounce h-5" style={{ animationDelay: '0s', animationDuration: '0.4s' }}></span>
                  <span className="w-1 bg-red-500 rounded-full animate-bounce h-3" style={{ animationDelay: '0.4s', animationDuration: '0.6s' }}></span>
                  <span className="w-1 bg-red-500 rounded-full animate-bounce h-4" style={{ animationDelay: '0.2s', animationDuration: '0.8s' }}></span>
                </div>

                <div className="bg-white/85 p-2.5 rounded-lg border border-red-100 text-[11px] leading-normal text-slate-800 max-h-24 overflow-y-auto italic text-left">
                  {transcript || "Listening... Speak clearly into your microphone."}
                </div>
              </div>
            ) : !isTranscribing && (
              <div className="space-y-2">
                <p className="text-[10px] text-brand-900/80 leading-normal text-left">
                  Record CAS meetings, unannounced worker visits, or telephone calls to transcribe, analyze, and instantly sync them into your active Case Folder documents list.
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={startRecording}
                    className="flex-1 py-1.5 px-3 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-[11px] font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors shadow-xs"
                  >
                    <Mic className="w-3.5 h-3.5 text-amber-300 animate-pulse" />
                    Start Meeting Recorder
                  </button>
                  {transcript.trim() && (
                    <button
                      onClick={() => setTranscript("")}
                      className="px-3 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-700 rounded-lg text-[10px] font-bold"
                    >
                      Reset
                    </button>
                  )}
              
              </div>
                </div>
            )}

            {transcript.trim() && !isRecording && !isTranscribing && (
              <div className="space-y-2 animate-fadeIn pt-1.5 border-t border-brand-100 text-left">
                <span className="text-[9px] text-slate-600 font-sans font-bold block">EDIT RECORDED SPEECH TEXT BEFORE TRANSCRIPTION PDF GENERATION:</span>
                <textarea
                  value={transcript}
                  onChange={(e) => setTranscript(e.target.value)}
                  className="w-full text-xs bg-white border border-gray-100 rounded-lg p-2 focus:outline-none focus:ring-1 focus:ring-brand-500 h-20 resize-none leading-relaxed text-slate-800"
                />
                <button
                  onClick={handleSaveSpeechTranscript}
                  disabled={isTranscribing}
                  className="w-full py-1.5 bg-slate-900 hover:bg-slate-800 text-white disabled:bg-slate-300 text-[11px] font-bold rounded-lg flex items-center justify-center gap-1.5 cursor-pointer shadow-xs transition-colors"
                >
                  <Sparkles className="w-3.5 h-3.5 text-brand-400" />
                  <span>Transcribe & Save as PDF</span>
                </button>
              </div>
            )}

            {voiceError && (
              <p className="text-[10px] text-red-600 font-sans italic leading-normal bg-red-50 p-2 rounded-lg border border-red-100 text-left">{voiceError}</p>
            )}
          </div>

          {/* Collapsible Glossary component of complex legal/CYFSA terminology */}
          <div className={`border border-slate-100 rounded-xl overflow-hidden shadow-2xs transition-all ${isGlossaryOpen ? "bg-white" : "bg-slate-50"}`}>
            <button
              type="button"
              onClick={() => setIsGlossaryOpen(!isGlossaryOpen)}
              className="w-full p-3 flex justify-between items-center bg-slate-50 hover:bg-white transition-colors"
            >
              <div className="flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-slate-700 shrink-0" />
                <span className="font-display font-semibold text-xs text-slate-800">CYFSA & Family Law Glossary</span>
                <span className="px-1.5 py-0.5 rounded-full bg-brand-50 border border-brand-100 text-brand-800 font-sans text-[9px] font-bold uppercase leading-none">
                  Auto-Check
                </span>
              </div>
              {isGlossaryOpen ? <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" /> : <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" />}
            </button>

            {isGlossaryOpen && (
              <div className="p-3.5 space-y-3.5 border-t border-slate-100 animate-fadeIn text-left">
                <p className="text-[10px] text-slate-500 leading-normal">
                  This glossary automatically scans terms in your active document and highlights them with active indicators.
                </p>

                <input
                  type="text"
                  value={glossarySearch}
                  onChange={(e) => setGlossarySearch(e.target.value)}
                  placeholder="Search terminology, e.g. CYFSA, Hearsay..."
                  className="w-full text-xs p-2 border border-slate-100 rounded-lg outline-none focus:ring-1 focus:ring-brand-500 focus:border-brand-500 bg-slate-50/50 text-slate-800"
                />

                <div className="space-y-2 max-h-60 overflow-y-auto">
                  {/* Filtered Glossary List */}
                  {GLOSSARY_TERMS.filter(item => 
                    item.term.toLowerCase().includes(glossarySearch.toLowerCase()) ||
                    item.definition.toLowerCase().includes(glossarySearch.toLowerCase()) ||
                    item.abbreviation.toLowerCase().includes(glossarySearch.toLowerCase())
                  ).map((item) => {
                    const isMatched = activeSelectedFile && activeSelectedFile.content && item.triggers.some(trig => containsTrigger(activeSelectedFile.content, trig));
                    const isExpanded = expandedTerm === item.term;

                    return (
                      <div 
                        key={item.term} 
                        className={`p-2.5 rounded-lg border transition-all ${
                          isMatched 
                            ? "bg-emerald-50/20 border-emerald-200 shadow-3xs" 
                            : "bg-white border-slate-100"
                        }`}
                      >
                        <div 
                          className="flex justify-between items-start cursor-pointer select-none"
                          onClick={() => setExpandedTerm(isExpanded ? null : item.term)}
                        >
                          <div>
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className={`text-xs font-bold ${isMatched ? "text-emerald-950 font-extrabold" : "text-slate-800"}`}>
                                {item.term}
                              </span>
                              {isMatched && (
                                <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 font-sans text-[8px] font-semibold animate-pulse leading-none shrink-0">
                                  <span className="w-1 h-1 rounded-full bg-emerald-600 block shrink-0" />
                                  Active in Doc
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] text-slate-500 block leading-normal mt-0.5">{item.abbreviation} • <span className="font-sans">{item.section}</span></span>
                          </div>
                          <span className="text-[10px] text-slate-500 font-sans">
                            {isExpanded ? "Collapse" : "Explain"}
                          </span>
                        </div>

                        {isExpanded && (
                          <div className="mt-2 text-[11px] leading-relaxed text-slate-600 border-t border-dashed border-slate-100 pt-2 animate-fadeIn space-y-1">
                            <p className="font-normal">{item.definition}</p>
                            <div className="bg-slate-100 p-1.5 rounded-md font-sans text-[9px] text-[#475569] leading-tight">
                              <strong>Search triggers:</strong> {item.triggers.join(", ")}
                            </div>
                          </div>

                                                    )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

          {/* RIGHT COLUMN: WORKSPACE SWITCHER */}
        <div className="lg:col-span-8 xl:col-span-9 min-w-0" id="workspace-action-screen">
          
          {/* TAB 1: FILE ORGANIZER DETAILS & ACTIVE DOCUMENT AUDIT */}
          {activeTab === "organizer" && (
            <div className="h-full space-y-4">
              {savedJobBannerState && activeJobId && !activeSelectedFile && (
                <div className="rounded-2xl border border-slate-200 bg-slate-50 p-5 space-y-3 text-center" role="status">
                  <p className="text-sm font-semibold text-slate-800">{recoveryCopy(savedJobBannerState).title}</p>
                  <p className="text-sm text-slate-700">{recoveryCopy(savedJobBannerState).body}</p>
                  {savedJobBannerState === "sign_in" && (
                    <button onClick={resumeAfterSignIn} className="px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-xs font-semibold cursor-pointer transition-all">
                      Sign in to continue
                    </button>
                  )}
                  {(savedJobBannerState === "network" || savedJobBannerState === "processing") && (
                    <button onClick={() => checkSavedJobAgain(activeJobId)} className="px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-xs font-semibold cursor-pointer transition-all">
                      Check again
                    </button>
                  )}
                  {savedJobBannerState === "unavailable" && (
                    <button onClick={dismissSavedJob} className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer transition-all">
                      Dismiss
                    </button>
                  )}
                </div>
              )}
              {activeSelectedFile ? (
                <div className="space-y-4 text-left">
                  
                  {/* File Metadata Header */}
                  <div className="bg-white rounded-xl border border-gray-100 p-4 shadow-3xs flex flex-wrap justify-between items-center gap-3">
                    <div className="min-w-0">
                      <span className={`px-2.5 py-0.5 border text-[10px] font-semibold rounded-full font-sans uppercase inline-block ${getCategoryColor(activeSelectedFile.category)}`}>
                        {activeSelectedFile.category}
                      </span>
                      <h3 className="font-display font-extrabold text-[#0f172a] text-lg mt-1 truncate">
                        {activeSelectedFile.name}
                      </h3>
                      <p className="text-[10px] font-sans text-slate-500 mt-0.5">
                        Uploaded on {activeSelectedFile.uploadedAt} • Type: {activeSelectedFile.mimeType}
                      </p>
                    </div>

                    {/* Automatic Pipeline Stage Indicator & Retry button */}
                    <div className="flex items-center gap-2 shrink-0">
                      {isActivelyAnalyzing && (
                        <span className={`px-3 py-1.5 rounded-lg text-xs font-sans font-bold flex items-center gap-1.5 border ${
                          isProcessingStalled
                            ? "bg-amber-50 text-amber-800 border-amber-300"
                            : "bg-brand-50 text-brand-800 border-brand-200"
                        }`}>
                          <Loader2 className={`w-3.5 h-3.5 animate-spin ${isProcessingStalled ? "text-amber-600" : "text-brand-600"}`} />
                          <span>{isProcessingStalled ? "Waiting on server response..." : (streamingProgress.message || "Analyzing key issues & evidence strength...")}</span>
                        </span>
                      )}

                      {activeSelectedFile.analysisStatus === "completed" && !hasTerminalFailure && (
                        <span className="px-3 py-1.5 bg-emerald-50 text-emerald-800 border border-emerald-200 rounded-lg text-xs font-sans font-bold flex items-center gap-1.5">
                          <Check className="w-4 h-4 text-emerald-600" />
                          <span>{activeReportMode === "deep" ? "Forensic Deep Scan Complete" : "Fast Analysis Complete"}</span>
                        </span>
                      )}

                      {hasTerminalFailure && (
                        <button
                          onClick={() => {
                            setSingleAnalysisError("");
                            setSingleAnalysisErrorCode(null);
                            setAnalyzerState("IDLE");
                            setIsProcessingStalled(false);
                            setIsRecoveringJob(false);
                            setIsSingleAnalyzing(false);
                            void triggerSingleAnalysis(activeSelectedFile);
                          }}
                          className="px-3.5 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-xs cursor-pointer transition-all"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Retry Analysis</span>
                        </button>
                      )}
                    </div>
                </div>

                  {(() => {
                    const errText = singleAnalysisError || (activeSelectedFile.analysisStatus === "failed" ? activeSelectedFile.analysisError : "") || "";
                    if (!errText) return null;
                    const isLimitReached = errText.includes("Purchase additional analyses to continue") || errText.includes("ANALYSIS_LIMIT_REACHED");
                    if (isLimitReached) {
                      return (
                        <div role="alert" className="bg-amber-50 border-2 border-amber-300 text-amber-950 rounded-xl p-4 text-xs font-sans space-y-2 shadow-xs" id="analysis-limit-reached-banner">
                          <div className="flex items-center gap-2 font-bold text-sm text-amber-900">
                            <AlertTriangle className="w-4.5 h-4.5 text-amber-600 shrink-0" />
                            <span>Package Analysis Limit Reached</span>
                          </div>
                          <p className="text-amber-900 font-medium leading-relaxed">
                            You&apos;ve used all analyses included in your package. Purchase additional analyses to continue.
                          </p>
                          <div className="pt-1 flex items-center gap-3">
                            <button
                              onClick={() => setLocation("/pricing")}
                              className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-bold text-xs shadow-xs transition flex items-center gap-1.5 cursor-pointer"
                            >
                              <span>Purchase Additional Analyses</span>
                              <ArrowRight className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div role="alert" className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-3 text-xs font-sans flex items-start gap-2" id="single-analysis-error-banner">
                        <span className="font-bold shrink-0">⚠️ Audit failed:</span>
                        <span className="break-words">{errText}</span>
                      </div>
                    );
                  })()}

                  {/* Document content viewer with custom Court Transcript Rendering & Density Limits Check */}
                  <div className="bg-white rounded-xl border border-gray-100 p-4 space-y-1.5 relative overflow-hidden" id="file-plain-viewer">
                    <div className="flex flex-wrap justify-between items-center pb-2 border-b border-gray-100 gap-2">
                      <h5 className="font-sans text-[10px] text-slate-500 font-extrabold uppercase flex items-center gap-1">
                        <FileText className="w-3.5 h-3.5 shrink-0" />
                        {activeSelectedFile.name.toLowerCase().includes("transcript") ? "VERBATIM COURT TRANSCRIPTION REPORT" : "File Plaintext Context"}
                      </h5>
                      <div className="flex items-center gap-2 flex-wrap">
                        {/* Word and Character Count Counter */}
                        <div className="flex items-center gap-1.5 bg-slate-100 px-2 py-0.5 rounded text-[10px] font-sans text-slate-600">
                          <span>Characters: <strong>{(activeSelectedFile.mimeType === "text/plain" || activeSelectedFile.sourcePages ? activeSelectedFile.content.length.toLocaleString() : "Pending extraction")}</strong></span>
                          <span className="text-slate-300">|</span>
                          <span>Words: <strong>{activeSelectedFile.mimeType === "text/plain" || activeSelectedFile.sourcePages ? activeSelectedFile.content.split(/\s+/).filter(Boolean).length.toLocaleString() : "Pending extraction"}</strong></span>
                        </div>

                        {activeSelectedFile.name.toLowerCase().includes("transcript") && (
                          <button
                            onClick={() => {
                              const printWindow = window.open("", "_blank");
                              if (printWindow) {
                                printWindow.document.write(`
                                  <html>
                                    <head>
                                      <title>Print Certified Transcript - ${escapeHtml(redactionEnabled ? "Document" : activeSelectedFile.name)}</title>
                                      <link rel="preconnect" href="https://fonts.googleapis.com" />
                                      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
                                      <link rel="stylesheet" data-print-fonts href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&amp;display=swap" />
                                      <style>
                                        body {
                                          font-family: 'Inter', 'Segoe UI', Arial, sans-serif;
                                          padding: 50px;
                                          color: #1e293b;
                                          background: white;
                                          line-height: 2.2;
                                          font-size: 13px;
                                        }
                                        .transcript {
                                          max-width: 850px;
                                          margin: 0 auto;
                                          position: relative;
                                          padding: 0 0 0 60px;
                                        }
                                        .margin-line {
                                          position: absolute;
                                          left: 45px;
                                          top: 0;
                                          bottom: 0;
                                          width: 1px;
                                          border-left: 2px solid #ef4444;
                                        }
                                        .line-numbers {
                                          position: absolute;
                                          left: 0;
                                          top: 0;
                                          width: 30px;
                                          text-align: right;
                                          color: #94a3b8;
                                          user-select: none;
                                        }
                                        pre {
                                          white-space: pre-wrap;
                                          margin: 0;
                                        }
                                        @media print {
                                          body { padding: 20px; }
                                        }
                                      </style>
                                    </head>
                                    <body>
                                      <div class="transcript">
                                        <div class="margin-line"></div>
                                        <pre>${escapeHtml(redactionEnabled ? "The document text is not included in a redacted copy." : activeSelectedFile.content)}</pre>
                                      </div>
                                    </body>
                                  </html>
                                `);
                                printWindow.document.close();
                                finishPrintWindow(printWindow);
                              } else if (redactionEnabled) {
                                alert("Your browser blocked the print window. Allow pop-ups to print the redacted copy.");
                              } else {
                                window.print();
                              }
                            }}
                            className="text-[10px] font-sans bg-brand-50 hover:bg-brand-100 text-brand-700 hover:text-brand-800 px-2 py-1 rounded font-bold uppercase tracking-wider flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <Printer className="w-3 h-3 shrink-0" />
                            Print Transcript PDF
                          </button>

                              )}
                    </div>
                  </div>

                    {/* Interactive Spot Search Bar for Parents */}
                    <div className="flex items-center gap-2 bg-brand-50/40 p-2 rounded-lg border border-brand-100/60 shadow-inner">
                      <span className="text-[10px] font-sans font-bold text-brand-800 uppercase flex items-center gap-1 shrink-0">
                        🔍 Dynamic Verification Spotter:
                      </span>
                      <input
                        type="text"
                        placeholder="Scrolls/highlights matches. Click 'Locate Phrase' on any violation card below..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        className="bg-white border border-brand-200 rounded px-2 py-1 text-xs grow outline-brand-500 font-sans text-slate-700 placeholder:text-slate-500"
                      />
                      {searchQuery && (
                        <button
                          onClick={() => setSearchQuery("")}
                          className="text-[10px] bg-slate-200 hover:bg-slate-300 text-slate-700 font-sans px-2.5 py-1 rounded font-bold cursor-pointer transition-colors"
                          title="Clear active highlight"
                        >
                          Reset
                        </button>
                      )}
                    </div>

                    {/* Word and Character Density Quality indicator bar */}
                    {(() => {
                      // For text/plain files, activeSelectedFile.content really is the
                      // text, so a word count is meaningful. For PDFs/images, content
                      // is the raw base64 file bytes — counting "words" in that (no
                      // whitespace) always returns ~1, which made this badge show
                      // "Low Context" for every single PDF regardless of how
                      // substantial it actually was. Real text extraction for those
                      // files happens server-side (Gemini OCR) during analysis, so we
                      // can't judge word density client-side before that runs.
                      if (activeSelectedFile.mimeType !== "text/plain" && !activeSelectedFile.sourcePages) {
                        return (
                          <div className="p-2 border rounded-lg text-[10px] leading-relaxed flex items-center gap-1 px-3 bg-slate-50 text-slate-600 border-slate-200 select-none text-left">
                            <span>📄 Text will be extracted from this document when you run analysis. Scanned pages use OCR.</span>
                          </div>
                        );
                      }
                      const wordCount = activeSelectedFile.content ? activeSelectedFile.content.split(/\s+/).filter(Boolean).length : 0;
                      let densityBadgeColor = "bg-rose-50 text-rose-700 border-rose-200";
                      let densityText = "⚠️ Low Context: Might result in generalized answers. Consider uploading or dictating additional details.";
                      if (wordCount >= 100 && wordCount <= 3000) {
                        densityBadgeColor = "bg-emerald-50 text-emerald-800 border-emerald-200";
                        densityText = "🟢 Optimal Context Spot: Excellent for accurate legal matching and prompt Case Assistant answer synthesis.";
                      } else if (wordCount > 3000) {
                        densityBadgeColor = "bg-amber-50 text-amber-800 border-amber-200";
                        densityText = "🟡 High Context Volume: Successfully loaded detailed records. Assistant answers will utilize high-level summaries.";
                      }
                      return (
                        <div className={`p-2 border rounded-lg text-[10px] leading-relaxed flex items-center gap-1 px-3 ${densityBadgeColor} select-none text-left`}>
                          <span>{densityText}</span>
                        </div>
                      );
                    })()}

                    {activeSelectedFile.name.toLowerCase().includes("transcript") ? (
                      /* Legal certified court transcript layout mockup */
                      <div className="relative border-l-4 border-red-500 bg-[#fafafa]/80 rounded-xl p-5 font-sans text-xs text-slate-800 leading-relaxed shadow-inner max-h-72 overflow-y-auto overflow-x-hidden text-left relative group">
                        {/* Official diagonal Watermark stamp */}
                        <div className="absolute top-3 right-3 border border-brand-300 bg-brand-50/95 text-brand-900 px-2.5 py-1 rounded text-[9px] font-extrabold uppercase tracking-widest rotate-3 select-none shrink-0 pointer-events-none shadow-xs">
                          CERTIFIED CASE SCAN
                        </div>
                        
                        {/* Verbatim dialog containing line numbers */}
                        <div className="grid grid-cols-[30px_1fr] gap-3">
                          {/* Simulated court reporter marginal numbering */}
                          <div className="border-r border-red-200 pr-2 select-none text-slate-300 text-right space-y-0.5 font-bold text-[10px] leading-6">
                            {Array.from({ length: Math.max(15, activeSelectedFile.content.split("\n").length) }).map((_, lineIdx) => (
                              <div key={lineIdx}>{lineIdx + 1}</div>
                            ))}
                          </div>
                          <div className="pl-1 whitespace-pre-wrap leading-relaxed text-slate-800 text-left font-sans text-xs">
                            {getHighlightedText(activeSelectedFile.content, searchQuery) || "Processing dialogue transcript text..."}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="max-h-56 overflow-y-auto p-3 bg-slate-50 border border-slate-100 rounded-lg text-xs font-sans text-slate-800 whitespace-pre-wrap leading-relaxed text-left" id="file-plain-content-viewer">
                        {activeSelectedFile.mimeType === "text/plain" 
                          ? getHighlightedText(activeSelectedFile.content, searchQuery) 
                          : `This is a ${activeSelectedFile.mimeType.startsWith("image/") ? "image" : "PDF"} file — its raw content isn't shown here as plain text. Run the audit above to have it read and analyzed.`}
                      </div>
                    )}

                  {/* Intensive Deep Scan Dashboard */}
                  {activeSelectedFile.analysisStatus === "completed" && (
                    <div className="bg-linear-to-br from-brand-950 via-slate-900 to-slate-950 text-white rounded-2xl p-5 border border-brand-800/45 space-y-4 shadow-lg relative overflow-hidden" id="deep-scan-dashboard">
                      <div className="absolute top-0 right-0 p-6 opacity-5 pointer-events-none">
                        <Scale className="w-48 h-48 text-brand-400" />
                      </div>
                      
                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="bg-brand-500/20 text-brand-300 border border-brand-400/30 text-[9px] uppercase font-sans font-bold px-2 py-0.5 rounded-full tracking-wider">
                              Advanced Verification Layer
                            </span>
                            {deepScanReports[activeSelectedFile.id] && (
                              <span className="bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 text-[9px] uppercase font-sans font-bold px-2 py-0.5 rounded-full tracking-wider">
                                Completed
                              </span>
    
                                                      )}
                          </div>
                          <h4 className="font-display font-black text-white text-[15px] flex items-center gap-1.5">
                            <span>🔍 High-Precision Deep Case Scan</span>
                          </h4>
                          <p className="text-slate-300 text-xs leading-relaxed max-w-xl">
                            Run an intensive context-weight verification scan to detect statutory omissions, unsworn hearsay, and construct strategic hearing rebuttals.
                          </p>
                        </div>

                        {!currentDeepReport && (
                          <div className="shrink-0">
                            <button
                              type="button"
                              onClick={() => triggerDeepScan(activeSelectedFile, checkExistingDeepScan)}
                              disabled={isDeepScanning}
                              className="px-4 py-2.5 bg-brand-600 hover:bg-brand-500 disabled:bg-slate-700 text-white font-semibold text-xs rounded-xl transition shadow-sm hover:shadow-md cursor-pointer flex items-center gap-1.5 uppercase tracking-wide shrink-0 font-display"
                            >
                              {isDeepScanning ? (
                                <>
                                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                  <span>Scanning File...</span>
                                </>
                              ) : (
                                <>
                                  <Sparkles className="w-3.5 h-3.5 text-brand-200 animate-pulse" />
                                  <span>{deepScanActionLabel}</span>
                                </>
      
                              )}
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Deep Scan Loading State */}
                      {isDeepScanning && deepScanFileId === activeSelectedFile.id && (
                        <div className="bg-slate-900/60 border border-brand-500/20 rounded-xl p-4 space-y-3 animate-pulse">
                          <div className="flex items-center gap-2 text-xs text-brand-300 font-sans font-bold">
                            <Loader2 className="w-4 h-4 text-brand-400 animate-spin animate-infinite" />
                            <span>{deepScanProgress.message || "Tracing omissions, evaluating CYFSA thresholds, and constructing defense retorts..."}</span>
                          </div>
                          <div className="w-full bg-slate-800 h-1.5 rounded-full overflow-hidden">
                            <div className="bg-brand-500 h-full rounded-full transition-all duration-300" role="progressbar" aria-label={deepScanProgress.message || "Processing document"} />
                          </div>
                        </div>
                      )}

                      {/* Deep Scan Error State */}
                      {deepScanError && !isDeepScanning && !deepScanReports[activeSelectedFile.id] && (
                        (deepScanError.includes("Purchase additional analyses to continue") || 
                         deepScanError.includes("ANALYSIS_LIMIT_REACHED") ||
                         deepScanError.includes("UPGRADE_REQUIRED") ||
                         deepScanError.includes("requires a paid plan") ||
                         deepScanError.includes("paid plan")) ? (
                          <div role="alert" className="bg-amber-950/70 border border-amber-400/40 rounded-xl p-4 text-xs text-amber-100 space-y-2" id="deep-scan-limit-reached-banner">
                            <div className="flex items-center gap-2 font-bold text-amber-300 text-sm">
                              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                              <span>Free Forensic Deep Scan Already Used</span>
                            </div>
                            <p className="leading-relaxed">
                              Each verified account includes one free Forensic Deep Scan. Yours has been used; purchase a plan for further Forensic analyses. Your completed reports stay available to view and export at no charge.
                            </p>
                            <div className="pt-1">
                              <button
                                onClick={() => setLocation("/pricing")}
                                className="px-3.5 py-1.5 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-lg transition text-xs flex items-center gap-1.5 cursor-pointer"
                              >
                                <span>View Plans &amp; Pricing</span>
                                <ArrowRight className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="bg-rose-950/40 border border-rose-500/30 rounded-xl p-4 text-xs text-rose-200 flex items-start gap-2">
                            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                            <span>{deepScanError}</span>
                          </div>
                        )
                      )}

                      {deepScanReports[activeSelectedFile.id] && (
                        <div className="flex flex-wrap gap-2 py-2">
                          <button type="button" onClick={() => printAnalyzer("quick")} className="rounded-lg border border-slate-500 px-3 py-2 text-xs font-bold text-white hover:bg-slate-700">Export Quick Review PDF</button>
                          <button type="button" onClick={() => printAnalyzer("deep")} className="rounded-lg bg-brand-600 px-3 py-2 text-xs font-bold text-white hover:bg-brand-500">Export Deep Scan PDF</button>
                          <button type="button" onClick={() => printAnalyzer("deep", "professional")} className="rounded-lg border border-slate-500 px-3 py-2 text-xs font-bold text-white hover:bg-slate-700">Professional brief (Deep Scan)</button>
                          <button type="button" onClick={() => printAnalyzer("quick", "professional")} className="rounded-lg border border-slate-500 px-3 py-2 text-xs font-bold text-white hover:bg-slate-700">Professional brief (Quick Review)</button>
                        </div>
                      )}
                      {/* Deep Scan Report Content */}
                      {deepScanReports[activeSelectedFile.id] && !isDeepScanning && (
                        <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-3 text-left text-slate-800 animate-fadeIn sm:p-4">
                          
                          {/* Block 1: Omissions */}
                          <div className="space-y-2">
                            <h5 className="analyzer-report-section-heading flex items-center gap-1.5 text-sm font-bold">
                              <ShieldAlert className="report-heading-icon h-3.5 w-3.5" />
                              <span>Statutory Omissions Identified (What CAS Omitted)</span>
                            </h5>
                            <div className="grid grid-cols-1 gap-2">
                              {(deepScanReports[activeSelectedFile.id].gaps || []).map((gap: string, i: number) => (
                                <div key={i} className="rounded-xl border border-rose-200 bg-white p-3 font-sans text-sm leading-relaxed text-slate-800">
                                  <strong>Omits Details:</strong> {gap}
                                </div>
                              ))}
                            </div>

                          </div>

                          {/* Block 2: Missing evidence items */}
                          <div className="space-y-2">
                            <h5 className="analyzer-report-section-heading flex items-center gap-1.5 text-sm font-bold">
                              <Info className="report-heading-icon h-3.5 w-3.5" />
                              <span>Parent's Evidence Response Checklist (To prove missing gaps)</span>
                            </h5>
                            <div className="grid grid-cols-1 gap-2">
                              {(deepScanReports[activeSelectedFile.id].missingEvidence || []).map((ev: string, i: number) => (
                                <div key={i} className="flex items-start gap-2 rounded-xl border border-amber-200 bg-white p-3 font-sans text-sm leading-relaxed text-slate-800">
                                  <span className="shrink-0 font-bold text-amber-800">☑</span>
                                  <span>{ev}</span>
                                </div>
                              ))}
                            </div>
                          </div>

                          {/* Block 3: Defense retorts */}
                          <div className="space-y-2">
                            <h5 className="analyzer-report-section-heading flex items-center gap-1.5 text-sm font-bold">
                              <Scale className="report-heading-icon h-3.5 w-3.5" />
                              <span>Avenue of Defense & Hearing Retorts</span>
                            </h5>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pb-1">
                              {(deepScanReports[activeSelectedFile.id].retorts || []).map((ret: any, i: number) => (
                                <div key={i} className="space-y-2 rounded-xl border border-slate-200 bg-white p-3.5 text-sm">
                                  <div className="border-b border-slate-200 pb-1.5">
                                    <span className="font-sans text-xs font-bold uppercase text-rose-800">Society Assert:</span>
                                    <p className="mt-0.5 font-medium italic text-slate-800">"{ret.claim}"</p>
                                  </div>
                                  <div className="space-y-1">
                                    <span className="block font-sans text-xs font-bold uppercase text-brand-800">Legal Rebuttal Rule:</span>
                                    <p className="text-slate-800">{ret.objection}</p>
                                  </div>
                                  <div className="rounded-lg border border-brand-100 bg-brand-50 p-2 text-sm leading-relaxed text-brand-950">
                                    <strong>Step Action:</strong> {ret.action}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>

                        </div>
                      )}
                    </div>
                  )}
                  </div>

                  {/* Detailed AI Audit Section */}
                  {displayedReport ? (
                    <div className="bg-white rounded-2xl border border-[#e2e8f0] p-5 md:p-6 space-y-6 shadow-xs animate-fadeIn text-left">
                      
                      {/* Top Header Row: Document Title, Credibility Score, Mode Switcher */}
                      <div 
                        id="report-overview-card"
                        className={`flex flex-col md:flex-row md:items-center justify-between pb-4 border-b border-gray-100 gap-4 transition-all rounded-xl p-2 ${
                          narration.isSegmentActive("header-title") ? "ring-2 ring-brand-500 bg-brand-50/50" : ""
                        }`}
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[10px] font-sans font-bold uppercase text-brand-600 flex items-center gap-1 leading-none">
                              <FileCheck className="w-3.5 h-3.5 text-emerald-600" /> Audited Findings
                            </span>
                            {/* Mode Indicator Badge */}
                            <span className={`px-2 py-0.5 rounded text-[10px] font-sans font-bold uppercase tracking-wide border ${
                              isReportForensic(displayedReport)
                                ? "bg-purple-100 text-purple-900 border-purple-200"
                                : "bg-blue-100 text-blue-900 border-blue-200"
                            }`}>
                              {isReportForensic(displayedReport) ? "Forensic In-Depth Scan" : "Quick Document Review"}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 mt-1">
                            <h4 className="font-display font-bold text-[#0f172a] text-lg truncate">
                              {displayedReport.documentTitle}
                            </h4>
                            <ParagraphListenButton 
                              segment={getReportSegment("header-title") || {
                                id: "header-title",
                                sectionId: "overview",
                                label: "Document Title",
                                text: `Document Under Review: ${displayedReport.documentTitle || 'Ontario Court Record'}. Classification: ${displayedReport.documentType || 'Ontario Court Record'}.`
                              }} 
                              iconOnly 
                            />
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-3 shrink-0">
                          {/* Segmented Mode Switcher (if both Quick Review and Forensic Deep Scan reports exist) */}
                          {currentQuickReport && currentDeepReport && (
                            <div className="inline-flex p-1 bg-slate-100 rounded-xl border border-slate-200 shadow-2xs">
                              <button
                                type="button"
                                onClick={() => setActiveReportMode("quick")}
                                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                  activeReportMode === "quick" ? "bg-white text-slate-900 shadow-xs" : "text-slate-600 hover:text-slate-900"
                                }`}
                              >
                                ⚡ Quick Review
                              </button>
                              <button
                                type="button"
                                onClick={() => setActiveReportMode("deep")}
                                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                  activeReportMode === "deep" ? "bg-purple-600 text-white shadow-xs" : "text-slate-600 hover:text-slate-900"
                                }`}
                              >
                                🔬 Forensic Deep Scan
                              </button>
                            </div>
                          )}

                          {/* "Run Deep Scan" action button if deep scan not yet run */}
                          {!currentDeepReport && (
                            <button
                              type="button"
                              onClick={() => triggerDeepScan(activeSelectedFile, checkExistingDeepScan)}
                              disabled={isDeepScanning}
                              className="px-3.5 py-1.5 bg-purple-600 hover:bg-purple-700 disabled:bg-slate-700 text-white font-semibold text-xs rounded-xl transition shadow-xs hover:shadow-md cursor-pointer flex items-center gap-1.5 uppercase tracking-wide shrink-0 font-display"
                            >
                              {isDeepScanning ? (
                                <>
                                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                  <span>Scanning...</span>
                                </>
                              ) : (
                                <>
                                  <Sparkles className="w-3.5 h-3.5 text-purple-200 animate-pulse" />
                                  <span>{deepScanActionLabel}</span>
                                </>
                              )}
                            </button>
                          )}

                          {/* Credibility Score Badge */}
                          <div className="text-right flex items-center gap-2 p-2 bg-slate-50 border border-gray-100 rounded-xl shrink-0">
                            <div>
                              <span className="text-[8px] font-sans tracking-wider block text-slate-500 font-bold">INTEGRITY WEIGHT</span>
                              <span className="text-xs text-slate-500">Credibility Index</span>
                            </div>
                            <div className="w-9 h-9 rounded-full bg-brand-900 flex items-center justify-center font-display font-extrabold text-white text-xs">
                              {displayedReport.completenessScore}%
                            </div>
                          </div>
                        </div>
                      </div>

                      {COURT_PREP_UI_ENABLED && (
                        <CourtPrepWorkspace report={displayedReport} documentTitle={displayedReport.documentTitle || "Analysis report"} redact={redactionEnabled} />
                      )}
                      <ParentReportSection report={displayedReport} enabled={PARENT_REPORT_UI_ENABLED} />
                      {PARENT_QA_UI_ENABLED && <EducationalQa report={displayedReport} />}

                      {/* Executive File Summary Block */}
                      {displayedReport.fileSummary && (
                        <div 
                          id="report-file-summary-block" 
                          className={`p-4 bg-white border border-slate-200 rounded-xl space-y-2 text-xs text-slate-800 transition-all ${
                            narration.isSegmentActive("summary-main") ? "ring-2 ring-brand-500 bg-amber-50/60 shadow-sm" : ""
                          }`}
                        >
                          <div className="analyzer-report-section-heading flex flex-wrap items-center justify-between gap-2">
                            <h4 className="flex min-w-0 items-center gap-1.5 text-sm font-bold">
                              <Sparkles className="report-heading-icon h-3.5 w-3.5" /> Executive Case Summary
                            </h4>
                            <ParagraphListenButton 
                              segment={getReportSegment("summary-main") || {
                                id: "summary-main",
                                sectionId: "overview",
                                label: "Executive Case Summary",
                                text: String(displayedReport.fileSummary || "")
                              }} 
                            />
                          </div>
                          <p className="leading-relaxed text-slate-700 font-sans italic">
                            {displayedReport.fileSummary}
                          </p>
                        </div>
                      )}

                      {/* Export & Redaction Toolbar */}
                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => printAnalyzer(activeReportMode === "deep" ? "deep" : "quick")}
                            className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg text-xs font-semibold flex items-center gap-1.5 border border-slate-300 cursor-pointer transition-all"
                          >
                            <Download className="w-3.5 h-3.5 text-slate-600" />
                            <span>Export Report PDF</span>
                          </button>
                          <FullReportListenButton report={displayedReport} />
                          {currentDeepReport && (
                            <button
                              type="button"
                              onClick={() => printAnalyzer("deep")}
                              className="px-3 py-1.5 bg-purple-50 hover:bg-purple-100 text-purple-900 rounded-lg text-xs font-semibold flex items-center gap-1.5 border border-purple-200 cursor-pointer transition-all"
                            >
                              <Download className="w-3.5 h-3.5 text-purple-600" />
                              <span>Export Forensic Scan PDF</span>
                            </button>
                          )}
                        </div>
                        <RedactionToggle enabled={redactionEnabled} onToggle={toggleRedaction} />
                      </div>

                      {/* Document Preview with Redaction Applied */}
                      {originalDocumentText && (
                        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
                          <p className="text-[10px] font-sans font-bold uppercase text-slate-600 mb-2">
                            {redactionEnabled ? "📄 Redacted Document Preview" : "📄 Document Preview"}
                          </p>
                          <div className="text-xs leading-relaxed text-slate-800 bg-white p-3 rounded border border-slate-200 font-sans max-h-36 overflow-auto whitespace-pre-wrap break-words">
                            {redactionEnabled 
                              ? redactDocumentText(originalDocumentText, knownNamesToRedact)
                              : originalDocumentText
                            }
                            {originalDocumentText.length >= 5000 && <p className="text-slate-500 mt-2">... (document continues)</p>}
                          </div>
                        </div>
                      )}

                      {/* One-page report (restored Oct 2026 layout): every section in one scrolling page */}

                      {/* ============================================================ */}
                      {/* SECTION 1: LAWYER BRIEF                                       */}
                      {/* ============================================================ */}
                      {(
                        <div className="space-y-5 animate-fadeIn">
                          {/* Educational Notice */}
                          <div className="p-3 bg-[#fffbeb] border border-[#fef3c7]/80 rounded-xl text-xs text-amber-900 flex gap-2">
                            <Info className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                            <span><strong>Regulatory Notice:</strong> {displayedReport.disclaimer}</span>
                          </div>

                          {/* Certified Citation Notice */}
                          <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-950 flex gap-2 items-start shadow-2xs">
                            <Scale className="w-4 h-4 text-emerald-600 shrink-0 mt-1" />
                            <div className="space-y-1">
                              <p className="font-bold text-emerald-900 flex items-center gap-1.5">
                                <span>⚖️</span> Citations & Analysis
                              </p>
                              <p className="text-[11px] text-emerald-800 leading-normal">
                                Where the app has its own entry for a section, the button opens that entry. The entry was not checked against the official statute. The app checks citations only against its list of confirmed section numbers. Confirm every citation with counsel.
                              </p>
                            </div>
                          </div>

                          {/* Auto-populate Legal Court Forms & Statements Handover */}
                          <div className="bg-brand-50 border border-brand-100 rounded-2xl p-4.5 flex flex-col md:flex-row items-start md:items-center justify-between gap-4 shadow-3xs">
                            <div className="space-y-1 text-left">
                              <h5 className="font-bold text-brand-950 flex items-center gap-1.5 text-xs uppercase tracking-wide leading-tight">
                                <Sparkles className="w-4 h-4 text-brand-600 animate-pulse shrink-0" /> Auto-populate Legal Court Forms & Statements
                              </h5>
                              <p className="text-[11px] text-brand-800 leading-normal">
                                Directly hand over these audited findings to automatically pre-fill your court reply forms, affidavits, and parental plan of care builders in the Draft Templates workspace.
                              </p>
                            </div>
                            <button
                              onClick={handleFormHandover}
                              className="w-full md:w-auto px-4.5 py-2.5 bg-brand-600 hover:bg-brand-700 active:bg-brand-800 text-white text-xs font-bold rounded-xl shadow-xs flex items-center justify-center gap-2 transition-all cursor-pointer border border-brand-700 uppercase tracking-wider shrink-0 font-sans"
                            >
                              <FileText className="w-4 h-4" />
                              <span>Handover to Templates</span>
                            </button>
                          </div>

                          {/* Lawyer Detailed Case Brief */}
                          {displayedReport.lawyerCaseBrief && displayedReport.lawyerCaseBrief.length > 0 ? (
                            <div className="bg-slate-900 text-white rounded-2xl p-5 md:p-6 space-y-4 shadow-md border border-slate-800 relative overflow-hidden" id="lawyer-detailed-case-brief">
                              <div className="absolute top-0 right-0 w-32 h-32 bg-brand-500/10 rounded-full blur-2xl pointer-events-none" />
                              <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-800">
                                <div className="flex items-center gap-2">
                                  <Briefcase className="w-5 h-5 text-brand-400" />
                                  <div>
                                    <h5 className="font-display font-bold text-sm tracking-wide text-white uppercase">
                                      Lawyer Detailed Case Brief
                                    </h5>
                                    <p className="text-[10px] text-brand-300 font-sans">
                                      Bullet Form Structure • Ready for Intake Sharing
                                    </p>
                                  </div>
                                </div>
                                <SectionListenButton 
                                  sectionId="guidance" 
                                  segments={reportSegments} 
                                  sectionTitle="Lawyer Detailed Case Brief" 
                                  label="Listen to Brief" 
                                />
                              </div>
                              
                              <div className="space-y-3.5 pt-1">
                                {displayedReport.lawyerCaseBrief.map((bullet: string, idx: number) => {
                                  const parts = bullet.split("**");
                                  const isBulletActive = narration.isSegmentActive(`brief-bullet-${idx}`);
                                  return (
                                    <div 
                                      key={idx} 
                                      id={`lawyer-brief-bullet-${idx}`} 
                                      className={`flex items-start justify-between gap-3 text-slate-300 leading-relaxed text-xs p-1.5 rounded-lg transition-all ${
                                        isBulletActive ? "ring-2 ring-brand-400 bg-brand-500/20 text-white" : ""
                                      }`}
                                    >
                                      <div className="flex items-start gap-3 flex-1">
                                        <span className="text-brand-400 font-bold shrink-0 mt-0.5 select-none">▪</span>
                                        <p className="text-slate-300">
                                          {parts.map((part: string, index: number) => 
                                            index % 2 === 1 ? (
                                              <strong key={index} className="text-white font-semibold">{part}</strong>
                                            ) : (
                                              part
                                            )
                                          )}
                                        </p>
                                      </div>
                                      <ParagraphListenButton 
                                        segment={getReportSegment(`brief-bullet-${idx}`) || {
                                          id: `brief-bullet-${idx}`,
                                          sectionId: "guidance",
                                          label: `Case Brief Point ${idx + 1}`,
                                          text: bullet.replace(/\*\*/g, ""),
                                          domId: `lawyer-brief-bullet-${idx}`,
                                        }} 
                                        iconOnly 
                                        className="shrink-0 text-slate-400 hover:text-white mt-0.5" 
                                      />
                                    </div>
                                  );
                                })}
                              </div>

                              {redactionEnabled && (
                                <p className="text-[10.5px] text-slate-400">Copy and download are off while redaction is on, because the brief contains case text.</p>
                              )}
                              <div className="flex flex-wrap gap-2.5 pt-4 border-t border-slate-800/85">
                                <button
                                  onClick={() => {
                                    const textToCopy = redactionEnabled ? undefined : displayedReport.lawyerCaseBrief?.map((b: string) => b.replace(/\*\*/g, "")).join("\n\n");
                                    if (textToCopy) {
                                      navigator.clipboard.writeText(textToCopy).then(
                                        () => alert("Success: Lawyer Case Brief copied to clipboard!"),
                                        () => alert("Couldn't copy to clipboard. Your browser may be blocking clipboard access.")
                                      );
                                    }
                                  }}
                                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white rounded-lg text-[10.5px] font-medium flex items-center gap-1.5 transition-colors border border-slate-700 cursor-pointer"
                                  title="Copy brief text to clipboard"
                                >
                                  <Copy className="w-3.5 h-3.5 text-brand-400" />
                                  <span>Copy Brief Text</span>
                                </button>

                                <button
                                  onClick={() => {
                                    if (redactionEnabled) return;
                                    const printWindow = window.open("", "_blank");
                                    if (!printWindow) {
                                      alert("Please allow pop-ups to save the brief as a PDF.");
                                      return;
                                    }
                                    printWindow.document.write(renderLawyerCaseBriefHtml(displayedReport, briefExportOptions));
                                    printWindow.document.close();
                                    finishPrintWindow(printWindow);
                                  }}
                                  className="px-3 py-1.5 bg-brand-600 hover:bg-brand-500 text-white rounded-lg text-[10.5px] font-medium flex items-center gap-1.5 transition-colors border border-brand-500 cursor-pointer"
                                  title="Open the formatted brief and save it as a PDF"
                                >
                                  <FileText className="w-3.5 h-3.5" />
                                  <span>Download PDF Brief</span>
                                </button>

                                <button
                                  onClick={() => {
                                    if (redactionEnabled) return;
                                    const blob = new Blob([formatLawyerCaseBriefText(displayedReport, briefExportOptions)], { type: "text/plain;charset=utf-8" });
                                    const url = URL.createObjectURL(blob);
                                    const a = document.createElement("a");
                                    a.href = url;
                                    a.download = `Lawyer_Case_Brief_${(displayedReport.documentTitle || "document").replace(/\s+/g, "_")}.txt`;
                                    document.body.appendChild(a);
                                    a.click();
                                    document.body.removeChild(a);
                                    URL.revokeObjectURL(url);
                                  }}
                                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white rounded-lg text-[10.5px] font-medium flex items-center gap-1.5 transition-colors border border-slate-700 cursor-pointer"
                                  title="Download an editable plain-text copy of the brief"
                                >
                                  <Download className="w-3.5 h-3.5 text-brand-400" />
                                  <span>Download .txt Brief</span>
                                </button>

                                <button
                                  onClick={() => {
                                    const isSaved = savedBriefs.some(
                                      b => b.documentId === (selectedFileId || "unknown") && 
                                      b.lawyerCaseBrief.join("\n") === displayedReport.lawyerCaseBrief.join("\n")
                                    );
                                    if (isSaved) {
                                      alert("Notice: This brief is already saved in your Briefs Archive!");
                                      return;
                                    }

                                    const newBrief: SavedBrief = {
                                      id: "brief-" + Date.now(),
                                      documentId: selectedFileId || "unknown",
                                      documentTitle: displayedReport.documentTitle || "Untitled Document",
                                      documentCategory: displayedReport.documentType || "General Document",
                                      savedAt: new Date().toLocaleDateString(undefined, { 
                                        year: 'numeric', 
                                        month: 'short', 
                                        day: 'numeric', 
                                        hour: '2-digit', 
                                        minute: '2-digit' 
                                      }),
                                      lawyerCaseBrief: displayedReport.lawyerCaseBrief,
                                      notes: ""
                                    };

                                    setSavedBriefs(prev => [newBrief, ...prev]);
                                    alert("Success: This case brief has been archived in the Saved Briefs tab! You can add notes, delete, or switch between saved briefs there.");
                                  }}
                                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-emerald-400 hover:text-emerald-300 rounded-lg text-[10.5px] font-medium flex items-center gap-1.5 transition-colors border border-slate-700 cursor-pointer"
                                  title="Archive this brief in the Saved Briefs tab"
                                >
                                  <Save className="w-3.5 h-3.5 text-emerald-400" />
                                  <span>Archive Brief</span>
                                </button>

                                <button
                                  disabled={redactionEnabled}
                                  onClick={() => {
                                    if (redactionEnabled) return;
                                    const stateToSave = {
                                      organizedFiles,
                                      selectedFileId,
                                      activeFolder,
                                      ragChatMessages,
                                      selectedReport,
                                      activeTab,
                                      savedBriefs
                                    };
                                    localStorage.setItem(getUserKey("OPA_DOC_ANALYZER_PROGRESS") || "OPA_DOC_ANALYZER_PROGRESS", JSON.stringify(stateToSave));
                                    alert("Your case brief was saved on this device for the Templates and Chat tools.");
                                  }}
                                  className="px-3 py-1.5 bg-brand-600 hover:bg-brand-500 text-white rounded-lg text-[10.5px] font-bold flex items-center gap-1.5 transition-colors border border-brand-700 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                                  title={redactionEnabled ? "Turn off redaction to save the full case on this device" : "Save the case brief on this device for the Templates and Chat tools"}
                                >
                                  <Scale className="w-3.5 h-3.5 text-white" />
                                  <span>Save Brief on This Device</span>
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="p-6 bg-slate-50 border border-slate-200 rounded-xl text-center text-xs text-slate-600">
                              No lawyer case brief generated for this document.
                            </div>
                          )}

                          {/* Forensic Verification Summary */}
                          {displayedReport.forensicVerification && (
                            <div
                              className={`rounded-xl border p-3.5 text-xs font-sans space-y-1 ${
                                isSecondReviewComplete(displayedReport.forensicVerification)
                                  ? "bg-emerald-50/60 border-emerald-200 text-emerald-950"
                                  : "bg-amber-50 border-amber-200 text-amber-950"
                              }`}
                              id="forensic-verification-summary"
                            >
                              <div className="font-bold">
                                {isSecondReviewComplete(displayedReport.forensicVerification)
                                  ? `Independent second review completed (${displayedReport.forensicVerification.checkedFindings ?? 0} findings checked)`
                                  : "Independent second review not completed"}
                              </div>
                              <p>{displayedReport.forensicVerification.overallAssessment || displayedReport.forensicVerification.reason}</p>
                            </div>
                          )}
                        </div>
                      )}

                      {/* ============================================================ */}
                      {/* SECTION 2: EVIDENCE & HEARSAY                                 */}
                      {/* ============================================================ */}
                      {(
                        <div className="space-y-4 animate-fadeIn">
                          <FoldableSection 
                            title={
                              <div className="flex items-center justify-between w-full">
                                <span>Evidence Objections & Hearsay ({displayedReport.redFlags?.length || 0})</span>
                                <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                                   <SectionListenButton 
                                     sectionId="redFlags" 
                                     segments={reportSegments} 
                                     sectionTitle="Evidence Findings" 
                                     label="Listen to Findings" 
                                   />
                                   <input type="checkbox" checked={factCheckEnabled} onChange={() => setFactCheckEnabled(!factCheckEnabled)} />
                                   <span className="text-[9px]">Fact-Check</span>
                                </div>
                              </div>
                            }
                            icon={<ShieldAlert className="w-4 h-4 text-rose-600 animate-pulse" />} 
                            isOpen={openReportSections.redFlags}
                            onToggle={() => setOpenReportSections(prev => ({ ...prev, redFlags: !prev.redFlags }))}
                          >
                            <div className="space-y-4">
                              {/* Platform-Level Explanation: Parents Rights & Court Formalities */}
                              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl flex items-start gap-2.5 text-xs text-slate-700">
                                <Info className="w-4 h-4 text-brand-600 shrink-0 mt-0.5" />
                                <div className="leading-relaxed">
                                  <strong className="text-slate-900 font-bold">Platform Educational Guidance:</strong> CYFSA Navigator analyzes document evidence and connects findings to official Ontario court forms for educational purposes. Parents have the legal right to represent themselves without a lawyer; legal representation is optional. However, specific court formalities are legally mandatory: affidavits (Forms 14A and 35.1A) must be sworn or affirmed before an authorized commissioner (available free of charge at Ontario family court counters), and all materials must adhere to strict Family Law Rules filing and service timelines.
                                </div>
                              </div>

                              {(displayedReport.redFlags || []).map((flag: any, idx: number) => {
                                const flagId = flag.id || `rf-${idx + 1}`;
                                const isFlagActive = narration.isSegmentActive(`rf-${flagId}`);
                                return (
                                  <div
                                    key={flagId}
                                    id={`red-flag-card-${flagId}`}
                                    className={`bg-white border p-4.5 rounded-xl space-y-3.5 text-xs shadow-xs transition-colors ${
                                      isFlagActive ? "border-rose-400 ring-2 ring-rose-500 bg-rose-50/30" : "border-gray-200 hover:border-brand-200"
                                    }`}
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-gray-100">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className={`px-2.5 py-1 rounded-md text-[10px] font-sans font-bold tracking-wide uppercase ${
                                          flag.severity?.includes("CRITICAL") ? "bg-rose-100 text-rose-800" : flag.severity?.includes("Worth") ? "bg-amber-100 text-amber-800" : "bg-brand-100 text-brand-800"
                                        }`}>
                                          {flag.severity}
                                        </span>
                                        {flag.modelSeverity && flag.modelSeverity !== flag.severity && (
                                          <span className="text-[10px] font-sans text-slate-600" title={flag.severityCapReason || ""}>
                                            Model severity: {flag.modelSeverity}. {flag.severityCapReason || "Limited by the quotation check."}
                                          </span>
                                        )}
                                        <span className="font-sans font-bold text-rose-800 text-xs px-2 py-0.5 bg-rose-50 rounded-md border border-rose-100">
                                          {flag.category}
                                        </span>
                                        {flag.evidenceClassification && (
                                          <span className="px-2 py-0.5 rounded-md text-[10px] font-sans font-bold bg-slate-100 text-slate-800 border border-slate-200 uppercase tracking-wide">
                                            Evidence: {flag.evidenceClassification}
                                          </span>
                                        )}
                                        {factCheckEnabled && (() => {
                                          // An internal-reference match is NOT verification against official legislation.
                                          const status = effectiveCitationStatus(flag);
                                          const matched = status === "INTERNAL_REFERENCE_MATCH";
                                          const none = status === "NONE";
                                          return (
                                            <span
                                              className={`px-2 py-0.5 rounded-md text-[10px] font-sans font-bold tracking-wide uppercase ${
                                                matched ? "bg-sky-100 text-sky-800" : none ? "bg-slate-100 text-slate-700" : "bg-rose-100 text-rose-800"
                                              }`}
                                              title={flag.citationReason || "Review this citation against official sources or with legal counsel"}
                                            >
                                              {matched ? "Internal reference match" : none ? "No statute cited" : "Citation unverified"}
                                            </span>
                                          );
                                        })()}
                                        {flag.forensicVerification && (
                                          <span
                                            className={`px-2 py-0.5 rounded-md text-[10px] font-sans font-bold tracking-wide uppercase border ${
                                              flag.forensicVerification.verdict === "SUPPORTED"
                                                ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                                                : flag.forensicVerification.verdict === "NEEDS_CONTEXT"
                                                  ? "bg-slate-50 text-slate-700 border-slate-200"
                                                  : "bg-amber-50 text-amber-800 border-amber-200"
                                            }`}
                                            title={flag.forensicVerification.note || ""}
                                          >
                                            Second review: {String(flag.forensicVerification.verdict || "").replace("_", " ")}
                                          </span>
                                        )}
                                      </div>
                                      {flag.legalReference && (
                                        <button
                                          onClick={() => openLegislativeReference(flag.legalReference)}
                                          className="font-sans text-brand-700 hover:text-brand-900 font-bold text-xs bg-brand-50 hover:bg-brand-100 border border-brand-200 px-3 py-1.5 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs"
                                          title="Open the statute reference for this citation"
                                        >
                                          <Scale className="w-3.5 h-3.5 text-brand-600" /> Statute reference: {flag.legalReference} ↗
                                        </button>
                                      )}
                                    </div>
                                    {flag.phraseDetected && (
                                      <div className="space-y-1.5 bg-slate-50/80 p-3 border border-slate-200/80 rounded-xl">
                                        <div className="flex justify-between items-center">
                                          <span className="text-[10px] font-sans font-bold text-slate-500 uppercase tracking-wider">Phrase in Document:</span>
                                          <button
                                            onClick={() => {
                                              setSearchQuery(flag.phraseDetected);
                                              const docViewer = document.getElementById("file-plain-content-viewer") || document.getElementById("file-plain-viewer");
                                              if (docViewer) {
                                                docViewer.scrollIntoView({ behavior: "smooth", block: "center" });
                                              }
                                            }}
                                            className="text-xs font-sans text-brand-700 bg-brand-50 hover:bg-brand-100 hover:text-brand-900 font-semibold px-2.5 py-1 rounded-md border border-brand-200 transition-colors cursor-pointer"
                                          >
                                            🔍 Locate Phrase
                                          </button>
                                        </div>
                                        <p className="italic text-slate-800 leading-relaxed font-sans bg-white p-3 border-l-4 border-amber-400 rounded-r-lg border-y border-r border-slate-200 text-xs shadow-2xs">
                                          "{flag.phraseDetected}"
                                        </p>
                                        {(() => {
                                          const display = QUOTE_DISPLAY[effectiveQuoteStatus(flag)];
                                          const page = flag.quoteLocation?.page;
                                          return display.verified ? (
                                            <p className="text-[10.5px] font-sans text-emerald-700 flex items-center gap-1">
                                              <Check className="w-3 h-3 shrink-0" /> {display.label}{page ? ` (page ${page})` : ""}
                                            </p>
                                          ) : (
                                            <p className="text-[10.5px] font-sans font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1">
                                              ⚠️ {display.label}{page ? ` (page ${page})` : ""}
                                            </p>
                                          );
                                        })()}
                                        {flag.verificationNote && (
                                          <p className="text-[10.5px] font-sans font-semibold text-amber-800">{flag.verificationNote}</p>
                                        )}
                                        {flag.classificationCaveat && (
                                          <p className="text-[10.5px] font-sans font-semibold text-amber-800">{flag.classificationCaveat}</p>
                                        )}
                                      </div>
                                    )}

                                    {flag.forensicVerification?.note && (
                                      <div className="text-[11px] font-sans text-slate-700 bg-slate-50 border border-slate-200 rounded-lg p-2.5">
                                        <strong>Independent second review:</strong> {flag.forensicVerification.note}
                                        {flag.originalSeverity && flag.originalSeverity !== flag.severity && (
                                          <span className="block mt-1 text-slate-500">Severity adjusted from "{flag.originalSeverity}" after review.</span>
                                        )}
                                      </div>
                                    )}

                                    <div className="text-slate-700 leading-relaxed text-xs space-y-1 font-sans">
                                      <span className="font-bold text-slate-900 block text-xs">Evidentiary Assessment:</span>
                                      <FormattedReportText content={flag.explanation} />
                                    </div>

                                    {flag.locationInDocument && (
                                      <div className="flex items-center gap-1.5 p-2 bg-brand-50/50 border border-brand-100/60 rounded-lg text-xs font-sans text-brand-950">
                                        <span className="shrink-0">📌</span>
                                        <span><strong>Verification Locator:</strong> <span className="underline font-semibold">{flag.locationInDocument}</span></span>
                                      </div>
                                    )}

                                    {(flag.parentActionStep || flag.verifyRequirement) && (
                                      <div className="p-3.5 bg-brand-50/70 border border-brand-100 rounded-xl text-xs text-brand-950 font-sans space-y-1.5">
                                        <div className="font-bold text-brand-900 border-b border-brand-100 pb-1 flex items-center gap-1.5 text-xs">
                                          <span>💡</span> Parent Action &amp; Defense Step:
                                        </div>
                                        <FormattedReportText content={flag.parentActionStep || flag.verifyRequirement} />
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                              {(!displayedReport.redFlags || displayedReport.redFlags.length === 0) && (
                                <div className="p-4 bg-emerald-50 text-emerald-800 text-xs rounded-xl border border-emerald-100 font-medium flex items-center gap-2">
                                  <Check className="w-4 h-4" /> No severe hearsay or timeline objections flagged.
                                </div>
                              )}
                            </div>
                          </FoldableSection>
                        </div>
                      )}

                      {/* ============================================================ */}
                      {/* SECTION 3: CHRONOLOGY                                         */}
                      {/* ============================================================ */}
                      {(
                        <div className="space-y-5 animate-fadeIn">
                          {((displayedReport.chronology?.length ?? 0) > 0 || (displayedReport.contradictions?.length ?? 0) > 0) ? (
                            <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-4 text-xs font-sans" id="report-chronology">
                              {(displayedReport.chronology?.length ?? 0) > 0 && (
                                <div className="space-y-2">
                                  <div className="analyzer-report-section-heading flex flex-wrap items-center justify-between gap-2">
                                    <h4 className="min-w-0 text-sm font-bold">Chronology (as stated in the document)</h4>
                                    <SectionListenButton 
                                      sectionId="chronology" 
                                      segments={reportSegments} 
                                      sectionTitle="Chronology & Contradictions" 
                                      label="Listen to Chronology" 
                                    />
                                  </div>
                                  <div className="overflow-x-auto">
                                    <table className="w-full text-left border-collapse">
                                      <thead>
                                        <tr className="text-[10px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                                          <th className="py-1.5 pr-3 font-bold">Date</th>
                                          <th className="py-1.5 pr-3 font-bold">Event</th>
                                          <th className="py-1.5 pr-3 font-bold">Evidence</th>
                                          <th className="py-1.5 font-bold">Source</th>
                                          <th className="py-1.5 font-bold w-8 text-right">Listen</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {displayedReport.chronology!.map((entry: any, i: number) => {
                                          const isRowActive = narration.isSegmentActive(`chrono-${i}`);
                                          return (
                                            <tr 
                                              key={i} 
                                              id={`chronology-row-${i}`} 
                                              className={`border-b border-slate-100 align-top transition-colors ${
                                                isRowActive ? "bg-brand-50/80 ring-2 ring-brand-500 rounded font-medium" : ""
                                              }`}
                                            >
                                              <td className="py-1.5 pr-3 whitespace-nowrap font-semibold text-slate-800">{entry.date}</td>
                                              <td className="py-1.5 pr-3 text-slate-700">{entry.event}</td>
                                              <td className="py-1.5 pr-3 text-[10px] font-bold text-slate-600">{entry.evidenceClassification}</td>
                                              <td className="py-1.5 text-slate-500">{entry.locationInDocument}</td>
                                              <td className="py-1.5 text-right">
                                                <ParagraphListenButton 
                                                  segment={getReportSegment(`chrono-${i}`) || {
                                                    id: `chrono-${i}`,
                                                    sectionId: "chronology",
                                                    label: `Chronology: ${entry.date || `Event ${i + 1}`}`,
                                                    text: `Date: ${entry.date || 'Undated'}. Event: ${entry.event || ''}. Evidence: ${entry.evidenceClassification || ''}. Location: ${entry.locationInDocument || ''}.`,
                                                    domId: `chronology-row-${i}`,
                                                  }} 
                                                  iconOnly 
                                                />
                                              </td>
                                            </tr>
                                          );
                                        })}
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              )}
                              {(displayedReport.contradictions?.length ?? 0) > 0 && (
                                <div className="space-y-2 pt-2 border-t border-slate-100">
                                  <h4 className="analyzer-report-section-heading text-sm font-bold">Internal Contradictions</h4>
                                  <ul className="space-y-2">
                                    {displayedReport.contradictions!.map((c: any, i: number) => {
                                      const isContraActive = narration.isSegmentActive(`contra-${i}`);
                                      return (
                                        <li 
                                          key={i} 
                                          id={`contradiction-item-${i}`} 
                                          className={`bg-amber-50/60 border border-amber-200 rounded-lg p-2.5 space-y-1 transition-all ${
                                            isContraActive ? "ring-2 ring-amber-500 bg-amber-100/80" : ""
                                          }`}
                                        >
                                          <div className="flex items-start justify-between gap-2">
                                            <p className="text-slate-800 flex-1">{c.description}</p>
                                            <ParagraphListenButton 
                                              segment={getReportSegment(`contra-${i}`) || {
                                                id: `contra-${i}`,
                                                sectionId: "chronology",
                                                label: `Contradiction ${i + 1}`,
                                                text: `Document Contradiction ${i + 1}: ${c.description || ''}. Significance: ${c.significance || ''}.`,
                                                domId: `contradiction-item-${i}`,
                                              }} 
                                              iconOnly 
                                              className="shrink-0" 
                                            />
                                          </div>
                                          {c.locations && c.locations.length > 0 && <p className="text-[10.5px] text-slate-500">Where: {c.locations.join("; ")}</p>}
                                          {c.significance && <p className="text-[10.5px] text-slate-600">{c.significance}</p>}
                                        </li>
                                      );
                                    })}
                                  </ul>
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="p-6 bg-slate-50 border border-slate-200 rounded-xl text-center text-xs text-slate-600">
                              No dated events or internal contradictions identified in this document.
                            </div>
                          )}

                          {/* Statutory Timeline & Procedural Violations */}
                          {displayedReport.proceduralTimelineViolations && displayedReport.proceduralTimelineViolations.length > 0 && (
                            <FoldableSection
                              title={<span className="flex items-center gap-1.5"><Clock className="w-4 h-4 text-amber-600" /> Statutory Timeline & Procedural Defects</span>}
                              summary={`${displayedReport.proceduralTimelineViolations?.length || 0} procedural defect(s) to review`}
                              isOpen={openReportSections.timeline}
                              onToggle={() => setOpenReportSections(prev => ({ ...prev, timeline: !prev.timeline }))}
                            >
                                <SectionListenButton 
                                  sectionId="timelines" 
                                  segments={reportSegments} 
                                  sectionTitle="Procedural Timelines" 
                                  label="Listen to Timelines" 
                                />
                              <div className="space-y-3.5">
                                {displayedReport.proceduralTimelineViolations.map((violation: any, idx: number) => {
                                  const isTlActive = narration.isSegmentActive(`timeline-${idx}`);
                                  return (
                                    <div 
                                      key={idx} 
                                      id={`timeline-card-${idx}`} 
                                      className={`bg-white border border-amber-200/70 p-4 rounded-xl space-y-3 text-xs shadow-xs hover:border-amber-400 transition-all ${
                                        isTlActive ? "ring-2 ring-amber-500 bg-amber-50/40 shadow-md" : ""
                                      }`}
                                    >
                                      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-amber-100">
                                        <div className="flex items-center gap-2">
                                          <span className="px-2 py-0.5 rounded text-[9px] font-sans font-semibold tracking-wider bg-amber-100 text-amber-800 uppercase">
                                            TIMELINE RULE
                                          </span>
                                          <span className="font-sans font-semibold text-amber-900 text-[11px]">{violation.timelineRule}</span>
                                        </div>
                                        <div className="flex items-center gap-2">
                                          <ParagraphListenButton 
                                            segment={getReportSegment(`timeline-${idx}`) || {
                                              id: `timeline-${idx}`,
                                              sectionId: "timelines",
                                              label: `Timeline: ${violation.timelineRule || `Timeline ${idx + 1}`}`,
                                              text: `Procedural Timeline: ${violation.timelineRule || ''}. Document Assertion: ${violation.documentAssertion || ''}. Legal Analysis: ${violation.evaluation || ''}. Citation: ${violation.citation || ''}. Action: ${violation.parentActionStep || ''}.`,
                                              domId: `timeline-card-${idx}`,
                                            }} 
                                          />
                                          <button
                                            onClick={() => openLegislativeReference(violation.citation)}
                                            className="font-sans text-amber-900 hover:text-amber-950 font-semibold text-[10px] bg-amber-50 hover:bg-amber-100 border border-amber-200 px-2.5 py-1 rounded flex items-center gap-1 transition-all cursor-pointer shadow-2xs"
                                            title="Open the statute reference for this citation"
                                          >
                                            <Scale className="w-3 h-3 text-amber-600" /> Statute reference: {violation.citation} ↗
                                          </button>
                                        </div>
                                      </div>
                                    
                                    {violation.documentAssertion && (
                                      <div className="space-y-1 bg-slate-50 p-2.5 border border-slate-100 rounded-lg">
                                        <div className="flex justify-between items-center">
                                          <span className="text-[9px] font-sans font-semibold text-slate-500 uppercase tracking-wider">Assertion in Document:</span>
                                          <button
                                            onClick={() => {
                                              setSearchQuery(violation.documentAssertion);
                                              const docViewer = document.getElementById("file-plain-content-viewer");
                                              if (docViewer) {
                                                docViewer.scrollIntoView({ behavior: 'smooth', block: 'center' });
                                              }
                                            }}
                                            className="text-[9px] font-sans text-brand-700 bg-brand-50 hover:bg-brand-100 hover:text-brand-900 font-semibold px-2 py-0.5 rounded border border-brand-200 transition-colors cursor-pointer"
                                          >
                                            🔍 Locate Segment
                                          </button>
                                        </div>
                                        <p className="italic text-slate-700 leading-relaxed font-normal bg-white p-2.5 border border-slate-100 rounded text-xs">
                                          "{violation.documentAssertion}"
                                        </p>
                                      </div>
                                    )}
              
                                    <div className="text-slate-700 leading-relaxed text-xs">
                                      <strong>Evaluation:</strong> <FormattedReportText text={violation.evaluation} />
                                    </div>

                                    {violation.locationInDocument && (
                                      <div className="flex items-center gap-1.5 p-2 bg-brand-50/50 border border-brand-100/40 rounded-lg text-xs font-sans text-brand-950">
                                        <span className="shrink-0">📌</span>
                                        <span><strong>Verification Locator:</strong> <span className="underline font-bold">{violation.locationInDocument}</span></span>
                                      </div>
                                    )}

                                    <div className="p-3 bg-amber-50/50 border border-amber-200 rounded-lg text-xs text-amber-950 font-medium space-y-1">
                                      <div className="font-bold text-amber-900 border-b border-amber-200/50 pb-0.5 flex items-center gap-1">
                                        <span>💡</span> Parent Action Plan:
                                      </div>
                                      <div className="text-xs leading-relaxed text-amber-950">
                                        <FormattedReportText text={violation.parentActionStep || "Verify this schedule with the court register immediately."} />
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                              </div>
                              </FoldableSection>
                          )}
                        </div>
                      )}

                      {/* ============================================================ */}
                      {/* SECTION 4: CYFSA THRESHOLDS                                   */}
                      {/* ============================================================ */}
                      {(
                        <div className="space-y-5 animate-fadeIn">
                          {/* Immediate Life-Safety Protection Thresholds */}
                          <FoldableSection
                            title={<span className="flex items-center gap-1.5">Immediate Life-Safety Protection Thresholds</span>}
                            summary={`${displayedReport.thresholdAnalysis?.length || 0} threshold(s) to review`}
                            isOpen={openReportSections.thresholds}
                            onToggle={() => setOpenReportSections(prev => ({ ...prev, thresholds: !prev.thresholds }))}
                          >
                              {displayedReport.thresholdAnalysis && displayedReport.thresholdAnalysis.length > 0 && (
                                <SectionListenButton 
                                  sectionId="thresholds" 
                                  segments={reportSegments} 
                                  sectionTitle="Statutory Thresholds" 
                                  label="Listen to Thresholds" 
                                />
                              )}
                            {(!displayedReport.thresholdAnalysis || displayedReport.thresholdAnalysis.length === 0) ? (
                              <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-600 space-y-1">
                                <p className="font-bold text-slate-800">
                                  {isReportForensic(displayedReport) ? "No statutory thresholds flagged" : "Not analyzed in Quick Review"}
                                </p>
                                <p>
                                  {isReportForensic(displayedReport)
                                    ? "No immediate life-safety protection threshold violations identified in this document. Confirm with counsel."
                                    : "Detailed statutory protection threshold assessment is generated in Forensic In-Depth mode. Click 'Run Deep Scan' above to assess against Ontario statutory removal thresholds."}
                                </p>
                              </div>
                            ) : (
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                {displayedReport.thresholdAnalysis.map((thresh: any, idx: number) => {
                                  const isThActive = narration.isSegmentActive(`threshold-${idx}`);
                                  return (
                                  <div 
                                    key={idx} 
                                    id={`threshold-card-${idx}`} 
                                    className={`p-3 bg-white border border-gray-100 rounded-lg space-y-1.5 transition-all ${
                                      isThActive ? "ring-2 ring-brand-500 bg-brand-50/50 shadow-sm" : ""
                                    }`}
                                  >
                                    <div className="flex justify-between items-center text-[10px] font-sans text-slate-600 font-semibold uppercase">
                                      <span>{thresh.thresholdChecked}</span>
                                      <div className="flex items-center gap-1.5">
                                        <ParagraphListenButton 
                                          segment={getReportSegment(`threshold-${idx}`) || {
                                            id: `threshold-${idx}`,
                                            sectionId: "thresholds",
                                            label: `Threshold: ${thresh.thresholdChecked || `Threshold ${idx + 1}`}`,
                                            text: `CYFSA Threshold Check: ${thresh.thresholdChecked || ''}. Status: ${thresh.isMet || ''}. Reasoning: ${thresh.reasoning || ''}. Law: ${thresh.primarySourceLaw || ''}.`,
                                            domId: `threshold-card-${idx}`,
                                          }} 
                                          iconOnly 
                                        />
                                        <span className={`px-2 py-0.5 rounded font-bold ${thresh.isMet === "Yes" ? "bg-rose-50 text-rose-800" : "bg-emerald-50 text-emerald-800"}`}>
                                          Analyzer read: {thresh.isMet}
                                        </span>
                                      </div>
                                    </div>
                                    <div className="text-xs text-slate-700 leading-relaxed">
                                      <FormattedReportText text={thresh.reasoning} />
                                    </div>
                                    <span className="text-[10px] text-brand-700 font-sans block font-semibold mt-1">Law: {thresh.primarySourceLaw}</span>
                                  </div>
                                  );
                                })}
                              </div>
                            )}
                          </FoldableSection>

                          {/* Charter & Human Rights Issues */}
                          {displayedReport.charterAndHumanRightsIssues && displayedReport.charterAndHumanRightsIssues.length > 0 && (
                            <div className="space-y-3 pt-2 border-t border-gray-100">
                              <div className="flex items-center justify-between gap-2">
                                <h5 className="font-display font-bold text-gray-900 text-xs uppercase tracking-wider flex items-center gap-1.5 text-slate-700">
                                  <ShieldAlert className="w-4 h-4 text-purple-600" /> Charter & Human Rights Issues ({displayedReport.charterAndHumanRightsIssues.length})
                                </h5>
                                <SectionListenButton 
                                  sectionId="charter" 
                                  segments={reportSegments} 
                                  sectionTitle="Charter & Human Rights" 
                                  label="Listen to Charter Issues" 
                                />
                              </div>
                              <div className="space-y-2">
                                {displayedReport.charterAndHumanRightsIssues.map((issue: string, idx: number) => {
                                  const isChActive = narration.isSegmentActive(`charter-${idx}`);
                                  return (
                                  <div 
                                    key={idx} 
                                    id={`charter-card-${idx}`} 
                                    className={`p-3 bg-purple-50/50 border border-purple-200/70 rounded-xl text-xs text-purple-950 flex items-start justify-between gap-2.5 transition-all ${
                                      isChActive ? "ring-2 ring-purple-500 bg-purple-100/70 shadow-sm" : ""
                                    }`}
                                  >
                                    <div className="flex items-start gap-2.5 flex-1">
                                      <span className="text-purple-600 font-bold shrink-0 mt-0.5">⚖️</span>
                                      <div className="text-slate-800 leading-relaxed flex-1">
                                        <FormattedReportText text={issue} />
                                      </div>
                                    </div>
                                    <ParagraphListenButton 
                                      segment={getReportSegment(`charter-${idx}`) || {
                                        id: `charter-${idx}`,
                                        sectionId: "charter",
                                        label: `Charter: Issue ${idx + 1}`,
                                        text: `Constitutional Protection ${idx + 1}: ${issue}`,
                                        domId: `charter-card-${idx}`,
                                      }} 
                                      iconOnly 
                                      className="shrink-0" 
                                    />
                                  </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* The 17 Clauses CAS Must Prove (Coaching Section) */}
                          <div className="bg-slate-50 border border-slate-200/80 p-5 rounded-2xl space-y-4">
                            <div className="flex items-start gap-3">
                              <div className="p-2 bg-brand-50 border border-brand-100 rounded-lg text-brand-700 shrink-0">
                                <Scale className="w-5 h-5" />
                              </div>
                              <div>
                                <h5 className="font-display font-extrabold text-[#0f172a] text-sm tracking-wide uppercase">
                                  The 17 Clauses CAS Must Prove Under (Section 74)
                                </h5>
                                <p className="text-[11px] text-slate-500 mt-0.5">
                                  Ontario Child, Youth and Family Services Act (CYFSA) s. 74(2) statutory evidentiary thresholds — a child is "in need of protection" only if at least one of these 17 clauses is met.
                                </p>
                              </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                              {[
                                { ground: "1. Physical Harm [s. 74(2)(a)]", desc: "The child has suffered physical harm inflicted by a parent, or due to parental failure." },
                                { ground: "2. Risk of Physical Harm [s. 74(2)(b)]", desc: "A risk of physical harm of the same kind, that the parent fails/is unable to protect against." },
                                { ground: "3. Sexual Abuse or Exploitation [s. 74(2)(c)]", desc: "The child has been sexually abused/exploited, or parent knew and failed to protect." },
                                { ground: "4. Risk of Sexual Abuse or Exploitation [s. 74(2)(d)]", desc: "A risk of abuse or exploitation of the same kind, with parent unable or failing to protect." },
                                { ground: "5. Child Sex Trafficking [s. 74(2)(d.1)]", desc: "The child has been sexually exploited through trafficking (added 2021)." },
                                { ground: "6. Risk of Child Sex Trafficking [s. 74(2)(d.2)]", desc: "A risk of sexual exploitation through trafficking (added 2021)." },
                                { ground: "7. Medical Neglect [s. 74(2)(e)]", desc: "Parent refuses or is unable to provide/consent to essential medical treatment." },
                                { ground: "8. Emotional Harm [s. 74(2)(f)]", desc: "The child has suffered emotional harm (anxiety, withdrawal) linked to the caregiver's conduct." },
                                { ground: "9. Emotional Harm, Services Refused [s. 74(2)(g)]", desc: "Emotional harm as above, and the caregiver refuses services or treatment to remedy it." },
                                { ground: "10. Risk of Emotional Harm [s. 74(2)(h)]", desc: "A risk of emotional harm of the same kind as (f)." },
                                { ground: "11. Risk of Emotional Harm, Services Refused [s. 74(2)(i)]", desc: "Risk of emotional harm as above, and the caregiver refuses preventive services or treatment." },
                                { ground: "12. Developmental Impairment [s. 74(2)(j)]", desc: "A condition that could seriously impair development if untreated, and treatment is refused." },
                                { ground: "13. Parental Death/Unavailability [s. 74(2)(k)]", desc: "The parent has died or is unavailable, with no adequate provision made for the child's care." },
                                { ground: "14. Under 12, Serious Harm Caused [s. 74(2)(l)]", desc: "Child is under 12, has caused serious harm/damage, and needed services are refused." },
                                { ground: "15. Under 12, Repeat Minor Harm [s. 74(2)(m)]", desc: "Child is under 12, has repeatedly caused minor harm through inadequate supervision." },
                                { ground: "16. Brought With Consent [s. 74(2)(n)]", desc: "Parent can't care for the child, who is brought to court with the parent's (and child's) consent." },
                                { ground: "17. Prescribed 16/17-Year-Old Circumstance [s. 74(2)(o)]", desc: "The child is 16 or 17 and a regulation-defined prescribed circumstance exists." }
                              ].map((item, i) => (
                                <div key={i} className="bg-white border border-slate-100 p-3 rounded-xl space-y-1 shadow-2xs hover:border-brand-100 transition-all">
                                  <span className="text-[11px] font-bold text-slate-900 block font-sans">{item.ground}</span>
                                  <p className="text-[10.5px] text-slate-500 leading-normal">{item.desc}</p>
                                </div>
                              ))}
                            </div>
                          </div>
                        </div>
                      )}

                      {/* ============================================================ */}
                      {/* SECTION 5: FINDINGS & LEGAL ASSESSMENT                        */}
                      {/* ============================================================ */}
                      {(
                        <div className="space-y-5 animate-fadeIn">
                          {/* Section Header Explanation */}
                          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-1">
                            <div className="analyzer-report-section-heading flex flex-wrap items-center justify-between gap-2">
                              <h5 className="min-w-0 text-sm font-bold">Findings &amp; Legal Assessment</h5>
                              <SectionListenButton 
                                sectionId="guidance" 
                                segments={reportSegments} 
                                sectionTitle="Action Plan & Guidance" 
                                label="Listen to Action Plan" 
                              />
                            </div>
                            <p className="text-xs text-slate-600">The quick flags identify potential concerns. The following checks explain the relevant protection thresholds, evidence to verify, missing support, and questions for counsel. These are preliminary document observations, not court findings.</p>
                          </div>

                          {/* Tri-Checklists */}
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2">
                            <FoldableSection
                              title={<span className="flex items-center gap-1.5"><Check className="w-3.5 h-3.5 text-brand-600" /> 1. Verify Checks</span>}
                              summary={`${displayedReport.whatToVerify?.length || 0} check(s) to make`}
                              isOpen={openReportSections.verify}
                              onToggle={() => setOpenReportSections(prev => ({ ...prev, verify: !prev.verify }))}
                            >
                              <ul className="space-y-2">
                                {(!displayedReport.whatToVerify || displayedReport.whatToVerify.length === 0) && (
                                  <li className="text-xs text-slate-500">No verification checks supplied in this report; this is not a finding that none exist.</li>
                                )}
                                {(displayedReport.whatToVerify || []).map((item: string, i: number) => {
                                  const isVerifyActive = narration.isSegmentActive(`verify-${i}`);
                                  return (
                                  <li 
                                    key={i} 
                                    id={`verify-item-${i}`} 
                                    className={`text-xs text-slate-700 leading-relaxed flex items-start justify-between gap-1.5 p-1 rounded transition-all ${
                                      isVerifyActive ? "ring-2 ring-brand-500 bg-brand-50/70" : ""
                                    }`}
                                  >
                                    <div className="flex items-start gap-1.5 flex-1">
                                      <span className="text-brand-600 font-bold shrink-0 mt-0.5">☐</span>
                                      <div className="flex-1">
                                        <FormattedReportText text={item} />
                                      </div>
                                    </div>
                                    <ParagraphListenButton 
                                      segment={getReportSegment(`verify-${i}`) || {
                                        id: `verify-${i}`,
                                        sectionId: "guidance",
                                        label: `Verification Check ${i + 1}`,
                                        text: `Item to verify: ${item}`,
                                        domId: `verify-item-${i}`,
                                      }} 
                                      iconOnly 
                                      className="shrink-0" 
                                    />
                                  </li>
                                  );
                                })}
                              </ul>
                            </FoldableSection>

                            <FoldableSection
                              title={<span className="flex items-center gap-1.5"><AlertTriangle className="w-3.5 h-3.5 text-rose-500" /> 2. Elements Missing</span>}
                              summary={`${displayedReport.whatIsMissing?.length || 0} missing element(s) to check`}
                              isOpen={openReportSections.missing}
                              onToggle={() => setOpenReportSections(prev => ({ ...prev, missing: !prev.missing }))}
                            >
                              <ul className="space-y-2">
                                {(!displayedReport.whatIsMissing || displayedReport.whatIsMissing.length === 0) && (
                                  <li className="text-xs text-slate-500">No missing evidence supplied in this report; this is not a finding that none exist.</li>
                                )}
                                {(displayedReport.whatIsMissing || []).map((item: string, i: number) => {
                                  const isMissingActive = narration.isSegmentActive(`missing-${i}`);
                                  return (
                                  <li 
                                    key={i} 
                                    id={`missing-item-${i}`} 
                                    className={`text-xs text-slate-700 leading-relaxed flex items-start justify-between gap-1.5 p-1 rounded transition-all ${
                                      isMissingActive ? "ring-2 ring-rose-500 bg-rose-50/70" : ""
                                    }`}
                                  >
                                    <div className="flex items-start gap-1.5 flex-1">
                                      <span className="text-rose-500 font-bold shrink-0 mt-0.5">⚠</span>
                                      <div className="flex-1">
                                        <FormattedReportText text={item} />
                                      </div>
                                    </div>
                                    <ParagraphListenButton 
                                      segment={getReportSegment(`missing-${i}`) || {
                                        id: `missing-${i}`,
                                        sectionId: "guidance",
                                        label: `Missing Element ${i + 1}`,
                                        text: `Missing evidentiary element: ${item}`,
                                        domId: `missing-item-${i}`,
                                      }} 
                                      iconOnly 
                                      className="shrink-0" 
                                    />
                                  </li>
                                  );
                                })}
                              </ul>
                            </FoldableSection>

                            <FoldableSection
                              title={<span className="flex items-center gap-1.5"><HelpCircle className="w-3.5 h-3.5 text-brand-600" /> 3. Ask Attorney</span>}
                              summary={`${displayedReport.whatToAskALawyer?.length || 0} question(s) to ask your lawyer`}
                              isOpen={openReportSections.questions}
                              onToggle={() => setOpenReportSections(prev => ({ ...prev, questions: !prev.questions }))}
                            >
                              <ul className="space-y-2">
                                {(!displayedReport.whatToAskALawyer || displayedReport.whatToAskALawyer.length === 0) && (
                                  <li className="text-xs text-slate-500">No questions for counsel supplied in this report; this is not a finding that none exist.</li>
                                )}
                                {(displayedReport.whatToAskALawyer || []).map((item: string, i: number) => {
                                  const isAskActive = narration.isSegmentActive(`ask-${i}`);
                                  return (
                                  <li 
                                    key={i} 
                                    id={`ask-item-${i}`} 
                                    className={`text-xs text-brand-900 bg-brand-50/40 p-2.5 rounded-lg border border-brand-100 leading-relaxed flex items-start justify-between gap-1.5 transition-all ${
                                      isAskActive ? "ring-2 ring-brand-500 bg-brand-100/70" : ""
                                    }`}
                                  >
                                    <div className="flex items-start gap-1.5 flex-1">
                                      <strong className="shrink-0 mt-0.5">Q:</strong>
                                      <div className="flex-1">
                                        <FormattedReportText text={item} />
                                      </div>
                                    </div>
                                    <ParagraphListenButton 
                                      segment={getReportSegment(`ask-${i}`) || {
                                        id: `ask-${i}`,
                                        sectionId: "guidance",
                                        label: `Question for Counsel ${i + 1}`,
                                        text: `Question for counsel: ${item}`,
                                        domId: `ask-item-${i}`,
                                      }} 
                                      iconOnly 
                                      className="shrink-0" 
                                    />
                                  </li>
                                  );
                                })}
                              </ul>
                            </FoldableSection>
                          </div>

                          {/* Deep Scan Specific Cards (Omissions & Defense Retorts) */}
                          {(currentDeepReport || (displayedReport.retorts && displayedReport.retorts.length > 0)) ? (
                            <div className="space-y-4 pt-4 border-t border-slate-200">
                              {/* Statutory Omissions */}
                              {((currentDeepReport?.gaps || displayedReport.gaps || []).length > 0) && (
                                <div className="space-y-2">
                                  <h5 className="analyzer-report-section-heading flex items-center gap-1.5 text-sm font-bold">
                                    <ShieldAlert className="report-heading-icon h-3.5 w-3.5" />
                                    <span>Statutory Omissions Identified (What CAS Omitted)</span>
                                  </h5>
                                  <div className="grid grid-cols-1 gap-2">
                                    {(currentDeepReport?.gaps || displayedReport.gaps || []).map((gap: string, i: number) => (
                                      <div key={i} className="bg-rose-50 border border-rose-200 p-3 rounded-xl text-slate-800 text-xs font-sans leading-relaxed">
                                        <strong>Omits Details:</strong> {gap}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                              {/* Hearing Retorts */}
                              {((currentDeepReport?.retorts || displayedReport.retorts || []).length > 0) && (
                                <div className="space-y-2">
                                  <h5 className="analyzer-report-section-heading flex items-center gap-1.5 text-sm font-bold">
                                    <Scale className="report-heading-icon h-3.5 w-3.5" />
                                    <span>Avenue of Defense & Hearing Retorts</span>
                                  </h5>
                                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                    {(currentDeepReport?.retorts || displayedReport.retorts || []).map((ret: any, i: number) => (
                                      <div key={i} className="bg-white border border-slate-200 p-3.5 rounded-xl space-y-2 text-xs shadow-3xs">
                                        <div className="border-b border-slate-100 pb-1.5">
                                          <span className="text-[10px] font-sans text-rose-700 font-bold uppercase">Society Assertion:</span>
                                          <p className="text-slate-800 italic mt-0.5 font-medium">"{ret.claim}"</p>
                                        </div>
                                        <div className="space-y-1">
                                          <span className="text-[10px] font-sans text-brand-700 font-bold uppercase block">Legal Rebuttal Rule:</span>
                                          <p className="text-slate-700">{ret.objection}</p>
                                        </div>
                                        <div className="bg-brand-50 border border-brand-100 p-2 rounded-lg text-brand-900 text-[11px] leading-relaxed">
                                          <strong>Step Action:</strong> {ret.action}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="p-4 bg-purple-50/70 border border-purple-200/80 rounded-xl text-xs text-purple-950 flex flex-col md:flex-row items-start md:items-center justify-between gap-3">
                              <div>
                                <h6 className="font-bold text-purple-900">Unlock Statutory Omissions & Hearing Retorts</h6>
                                <p className="text-purple-800 text-[11px] mt-0.5">Run Forensic Deep Scan to reveal what CAS omitted from the document and construct structured hearing objections.</p>
                              </div>
                              <button
                                onClick={() => triggerDeepScan(activeSelectedFile, checkExistingDeepScan)}
                                disabled={isDeepScanning}
                                className="px-3.5 py-1.5 bg-purple-600 hover:bg-purple-700 text-white rounded-lg font-bold text-xs shrink-0 cursor-pointer transition-all"
                              >
                                {isDeepScanning ? "Scanning..." : deepScanActionLabel}
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* ============================================================ */}
                      {/* SECTION 6: AGENCY COMPLIANCE MATRIX                          */}
                      {/* ============================================================ */}
                      {(
                        <div className="space-y-5 animate-fadeIn">
                          <AgencyComplianceMatrixView
                            matrix={displayedReport.complianceMatrix}
                            openLegislativeReference={openLegislativeReference}
                          />
                        </div>
                      )}

                    </div>
                  ) : (
                    <div className="bg-slate-50 border border-dashed border-gray-200 py-10 px-6 rounded-2xl text-center space-y-5">
                      {isActivelyAnalyzing ? (
                        <div className="space-y-4 max-w-md mx-auto">
                          <div className="relative inline-block">
                            <div className="w-14 h-14 rounded-full border-4 border-brand-100 border-t-brand-600 animate-spin" />
                            <Scale className="w-6 h-6 text-brand-600 absolute inset-0 m-auto animate-pulse" />
                          </div>
                          <div className="space-y-2">
                            <div className="flex justify-between items-center text-xs font-sans font-semibold text-slate-700">
                              <span className="flex items-center gap-1.5">
                                <span className={`inline-block w-2 h-2 rounded-full ${isProcessingStalled ? 'bg-amber-500 animate-pulse' : 'bg-emerald-500 animate-pulse'}`} />
                                <span>{isProcessingStalled ? "Processing taking longer than expected. Monitoring server connection..." : (streamingProgress.message || "Auditing document against statutory thresholds...")}</span>
                              </span>
                              <span className={isProcessingStalled ? "text-amber-600 font-medium" : "text-brand-600"}>{streamingProgress.stage === "extracting" ? "Reading pages" : "Processing"}</span>
                            </div>
                            <div className="w-full bg-slate-200 rounded-full h-2 overflow-hidden">
                              <div
                                className="bg-brand-600 h-2 rounded-full transition-all duration-500 ease-out"
                                role="progressbar" aria-label={streamingProgress.message || "Processing document"}
                              />
                            </div>
                          </div>
                          {preliminaryBrief && (
                            <section className="text-left bg-white border border-amber-300 rounded-lg p-3 max-h-80 overflow-y-auto" aria-label="Preliminary case brief">
                              <h3 className="font-sans font-bold text-sm text-slate-900 mb-2">Preliminary case brief — not yet verified</h3>
                              <p className="font-sans text-xs text-amber-800 mb-2">This early analysis may contain errors. Verify findings and citations in the completed report before relying on them.</p>
                              <div className="font-sans text-xs whitespace-pre-wrap text-slate-800">{preliminaryBrief}</div>
                            </section>
                          )}
                          {completedSections.length > 0 && (
                            <ul className="text-left text-[11px] font-sans text-slate-600 space-y-1 bg-white border border-slate-200 rounded-lg p-2.5" aria-label="Completed report sections">
                              {completedSections.map(section => (
                                <li key={section} className="flex items-center gap-1.5">
                                  <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                  {/* At this point a section has only passed format validation: quotations and citations are checked when the
                                      report completes, and Forensic findings are independently verified after that. */}
                                  <span>{REPORT_SECTION_LABELS[section] || section} drafted{analysisMode === "full" ? " — awaiting independent verification" : " — quotes checked when the report is complete"}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                          <p className="text-[11px] text-slate-500 font-sans">
                            🛡️ A credit is only used when the analysis completes. If your connection drops, the finished report can still be recovered on this page.
                          </p>
                          <div className="pt-1 flex items-center justify-center">
                            <button
                              type="button"
                              onClick={() => {
                                // Only stops this page waiting; the server may still finish. The job id
                                // stays saved, so reopening the page recovers the result.
                                stopWaitingRef.current = true;
                                setIsSingleAnalyzing(false);
                                setIsBulkAnalyzing(false);
                                setAnalyzerState("ERROR");
                                setSingleAnalysisErrorCode("STOPPED_WAITING");
                                setSingleAnalysisError("You stopped waiting. The analysis may still finish on the server - reopen this page in a few minutes to see the result before starting it again.");
                                setOrganizedFiles(prev => prev.map(f =>
                                  f.id === activeSelectedFile.id ? { ...f, analysisStatus: "failed", analysisError: "Stopped waiting. Reopen this page later to recover the result." } : f
                                ));
                              }}
                              className="text-[11px] text-slate-500 hover:text-red-600 underline font-sans cursor-pointer transition-colors"
                            >
                              Stop waiting
                            </button>
                          </div>
                        </div>
                      ) : hasTerminalFailure ? (
                        <div className="space-y-4 max-w-md mx-auto text-center" id="analysis-failed-view">
                          <div className="w-12 h-12 bg-red-100 text-red-600 rounded-full flex items-center justify-center mx-auto">
                            <AlertTriangle className="w-6 h-6" />
                          </div>
                          <div className="space-y-1">
                            <h5 className="font-display font-bold text-gray-800 text-sm">Analysis Could Not Complete</h5>
                            <p className="text-xs text-red-700 bg-red-50 p-2.5 rounded-lg border border-red-200">
                              {activeSelectedFile.analysisError || singleAnalysisError || "The AI analysis engine is temporarily busy or unreachable. Your document is safe."}
                            </p>
                          </div>
                          {recoveryState && recoveryState !== "completed" && recoveryState !== "failed" ? (
                            <div className="text-xs text-slate-700 bg-slate-50 p-2.5 rounded-lg border border-slate-200">
                              {recoveryCopy(recoveryState).body}
                            </div>
                          ) : singleAnalysisErrorCode !== "STOPPED_WAITING" && !UNCONFIRMED_OUTCOME_CODES.has(singleAnalysisErrorCode || "") && (
                            <div className="bg-emerald-50 text-emerald-800 border border-emerald-200 rounded-lg p-2.5 text-xs font-medium flex items-center justify-center gap-1.5">
                              <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0" />
                              <span>This attempt did not use a credit.</span>
                            </div>
                          )}
                          {recoveryState === "sign_in" ? (
                            <button
                              onClick={resumeAfterSignIn}
                              className="px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-2 shadow-xs cursor-pointer transition-all"
                            >
                              <span>Sign in to continue</span>
                            </button>
                          ) : (recoveryState === "network" || recoveryState === "processing" || recoveryState === "completed") && activeJobId ? (
                            <button
                              onClick={() => checkSavedJobAgain(activeJobId)}
                              className="px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-2 shadow-xs cursor-pointer transition-all"
                            >
                              <RefreshCw className="w-4 h-4" />
                              <span>{recoveryState === "completed" ? "Open saved report" : "Check again"}</span>
                            </button>
                          ) : rateLimitCountdown !== null && rateLimitCountdown > 0 ? (
                            <div className="text-xs text-amber-700 font-sans font-semibold bg-amber-50 p-2 rounded-lg border border-amber-200">
                              ⏳ Rate limit in effect. Retrying in {rateLimitCountdown}s...
                            </div>
                          ) : (
                            <button
                              onClick={() => {
                                setSingleAnalysisError("");
                                setSingleAnalysisErrorCode(null);
                                setAnalyzerState("IDLE");
                                setIsProcessingStalled(false);
                                setIsRecoveringJob(false);
                                setIsSingleAnalyzing(false);
                                void triggerSingleAnalysis(activeSelectedFile);
                              }}
                              className="px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-2 shadow-xs cursor-pointer transition-all"
                            >
                              <RefreshCw className="w-4 h-4" />
                              <span>Retry Analysis</span>
                            </button>
                          )}
                        </div>
                      ) : (
                        <>
                          <Sparkles className="w-12 h-12 text-slate-300 mx-auto" />
                          <div className="space-y-1">
                            <h5 className="font-display font-bold text-gray-700 text-sm">Ready for Document Analysis</h5>
                            <p className="text-xs text-slate-500 max-w-sm mx-auto p-1">
                              Click "Run Analysis Now" below to audit this document against CYFSA statutory thresholds.
                            </p>
                            <button
                              onClick={() => triggerSingleAnalysis(activeSelectedFile)}
                              className="mt-2 px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-2 shadow-xs cursor-pointer transition-all"
                            >
                              <Sparkles className="w-4 h-4" />
                              <span>Run Analysis Now</span>
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-6" id="multi-case-ledger">
                  {/* Ledger Header */}
                  <div className="bg-slate-900 rounded-2xl border border-slate-800 p-6 text-left shadow-lg relative overflow-hidden">
                    <div className="absolute top-0 right-0 p-8 opacity-10 pointer-events-none">
                      <FolderOpen className="w-40 h-40 text-brand-400" />
                    </div>
                    <div className="relative z-10 space-y-2">
                      <span className="bg-brand-500/20 text-brand-300 border border-brand-400/30 text-[10px] uppercase font-sans font-bold px-2.5 py-0.5 rounded-full tracking-wider">
                        Cabinet Executive Ledger
                      </span>
                      <h3 className="font-display font-black text-white text-2xl">
                        📁 Multi-Case Document Ledger & Summary Dashboard
                      </h3>
                      <p className="text-slate-300 text-xs leading-relaxed max-w-2xl">
                        This executive overview auto-updates in real-time as each document is uploaded and analyzed. Scan below for automated file summaries, lawyer case briefs, evidentiary scores, and critical risk signals across your entire child welfare file repository.
                      </p>
                    </div>
                  </div>

                  {organizedFiles.length === 0 ? (
                    <div className="bg-slate-50 border border-dashed border-gray-200 rounded-2xl p-12 text-center flex flex-col items-center justify-center space-y-4">
                      <FileText className="w-16 h-16 text-slate-400" />
                      <div>
                        <h4 className="font-display font-semibold text-gray-700 text-sm">No Files Uploaded Yet</h4>
                        <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
                          Upload family documents, CAS reports, court letters, or voice journals in the Left Case Folders panel to populate this live Multi-Case Ledger.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="bg-white rounded-2xl border border-gray-100 p-5 shadow-3xs space-y-3" id="cross-document-timeline-card">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <h4 className="font-display font-bold text-[#0f172a] text-sm">Cross-Document Case Timeline</h4>
                          <p className="text-xs text-slate-500 mt-0.5 max-w-xl">
                            Merges every document below into one dated, sourced timeline — and flags where two documents
                            disagree, or where one document promises something (like a second worker reviewing a
                            recording) that never shows up again anywhere else. Every line is tied back to a specific
                            document; nothing is invented.
                          </p>
                        </div>
                        <button
                          onClick={() => setTimelineConfirmOpen(true)}
                          disabled={isBuildingTimeline || organizedFiles.filter(f => f.content?.trim()).length < 2}
                          className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-2xs cursor-pointer transition-all disabled:bg-slate-300 shrink-0"
                          title={organizedFiles.filter(f => f.content?.trim()).length < 2 ? "Add at least two documents with text first" : ""}
                        >
                          {isBuildingTimeline ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <FolderOpen className="w-3.5 h-3.5" />}
                          <span>{isBuildingTimeline ? "Cross-referencing..." : "Build Case Timeline"}</span>
                        </button>
                      </div>

                      <div>
                        <label className="text-[10px] font-sans font-extrabold uppercase text-slate-500">
                          Your Own Account (optional, but this is what makes the check real)
                        </label>
                        <textarea
                          value={parentClaimsInput}
                          onChange={(e) => setParentClaimsInput(e.target.value)}
                          placeholder={`Type what you believe happened, in your own words — e.g. "Joseph told me he heard adult voices and would get a second worker to review it, but that never went anywhere." Each specific claim will be checked against the documents below and marked as confirmed, contradicted, or not addressed — the same way a lawyer or a careful colleague would check it before you rely on it.`}
                          rows={3}
                          className="mt-1 w-full text-xs border border-gray-200 rounded-lg p-2.5 focus:outline-none focus:ring-2 focus:ring-brand-200"
                        />
                      </div>

                      {timelineConfirmOpen && (
                        <div role="dialog" aria-label="Confirm AI case timeline" className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl p-3 text-xs font-sans space-y-2">
                          <p className="font-semibold">This uses AI credit.</p>
                          <p>
                            Building this timeline sends the full extracted text of {organizedFiles.filter(f => f.content?.trim()).length} document(s)
                            to the AI service and can use credit from your plan. It runs once, only when you confirm.
                          </p>
                          <p className="text-amber-800">The case points and the timeline shown from your own analyses are built without AI credit.</p>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              disabled={isBuildingTimeline}
                              onClick={() => { setTimelineConfirmOpen(false); void handleBuildCaseTimeline(); }}
                              className="px-3 py-1.5 bg-slate-900 text-white rounded-lg text-xs font-semibold disabled:bg-slate-300"
                            >
                              Build timeline and use credit
                            </button>
                            <button type="button" onClick={() => setTimelineConfirmOpen(false)} className="px-3 py-1.5 border border-slate-300 rounded-lg text-xs">
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      {timelineError && (
                        <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-3 text-xs font-sans flex items-start gap-2">
                          <span className="font-bold shrink-0">⚠️</span>
                          <span className="break-words">{timelineError}</span>
                        </div>
                      )}

                      {caseTimeline && (
                        <div className="space-y-5 pt-2">
                          {Array.isArray(caseTimeline.timeline) && caseTimeline.timeline.length > 0 && (
                            <div>
                              <h5 className="font-sans text-[10px] text-slate-500 font-extrabold uppercase mb-2">Timeline</h5>
                              <div className="space-y-2">
                                {caseTimeline.timeline.map((row: any, i: number) => (
                                  <div key={i} className="border border-gray-100 rounded-lg p-3 text-xs">
                                    <div className="flex justify-between gap-2 flex-wrap">
                                      <span className="font-bold text-slate-800">{row.date || "undated"}</span>
                                      <span className="text-[10px] font-sans text-slate-400">
                                        {Array.isArray(row.sources) ? row.sources.join(" · ") : ""}
                                      </span>
                                    </div>
                                    <p className="text-slate-700 mt-1">{row.event}</p>
                                    {row.quote && <p className="text-slate-500 italic mt-1">"{row.quote}"</p>}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {Array.isArray(caseTimeline.conflicts) && caseTimeline.conflicts.length > 0 && (
                            <div>
                              <h5 className="font-sans text-[10px] text-amber-700 font-extrabold uppercase mb-2">Conflicts Between Documents</h5>
                              <div className="space-y-2">
                                {caseTimeline.conflicts.map((c: any, i: number) => (
                                  <div key={i} className="border border-amber-200 bg-amber-50 rounded-lg p-3 text-xs space-y-1">
                                    <p className="font-bold text-amber-900">{c.topic}</p>
                                    <p><span className="font-sans text-[10px] text-slate-500">{c?.documentA?.source}:</span> {c?.documentA?.saysWhat}</p>
                                    <p><span className="font-sans text-[10px] text-slate-500">{c?.documentB?.source}:</span> {c?.documentB?.saysWhat}</p>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {Array.isArray(caseTimeline.openItems) && caseTimeline.openItems.length > 0 && (
                            <div>
                              <h5 className="font-sans text-[10px] text-brand-700 font-extrabold uppercase mb-2">Open Items (Promised, Never Followed Up)</h5>
                              <div className="space-y-2">
                                {caseTimeline.openItems.map((o: any, i: number) => (
                                  <div key={i} className="border border-brand-200 bg-brand-50 rounded-lg p-3 text-xs space-y-1">
                                    <p><span className="font-sans text-[10px] text-slate-500">Promised in {o.promisedIn}:</span> {o.whatWasPromised}</p>
                                    <p className="text-slate-500">Never addressed in: {o.neverAddressedIn}</p>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {Array.isArray(caseTimeline.claimChecks) && caseTimeline.claimChecks.length > 0 && (
                            <div>
                              <h5 className="font-sans text-[10px] text-slate-500 font-extrabold uppercase mb-2">Your Claims, Checked Against the Documents</h5>
                              <div className="space-y-2">
                                {caseTimeline.claimChecks.map((c: any, i: number) => {
                                  const verdictStyle = c.verdict === "CONFIRMED"
                                    ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                                    : c.verdict === "CONTRADICTED"
                                    ? "border-red-200 bg-red-50 text-red-800"
                                    : "border-slate-200 bg-slate-50 text-slate-600";
                                  return (
                                    <div key={i} className={`border rounded-lg p-3 text-xs space-y-1 ${verdictStyle}`}>
                                      <div className="flex justify-between gap-2 flex-wrap">
                                        <p className="font-bold">{c.claim}</p>
                                        <span className="text-[10px] font-sans uppercase font-extrabold shrink-0">{c.verdict}</span>
                                      </div>
                                      <p>{c.explanation}</p>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {Array.isArray(caseTimeline.requiresConfirmation) && caseTimeline.requiresConfirmation.length > 0 && (
                            <div>
                              <h5 className="font-sans text-[10px] text-slate-500 font-extrabold uppercase mb-2">Questions for Counsel</h5>
                              <ul className="list-disc list-inside text-xs text-slate-700 space-y-1">
                                {caseTimeline.requiresConfirmation.map((q: string, i: number) => <li key={i}>{q}</li>)}
                              </ul>
                            </div>
                          )}

                          <p className="text-[10px] text-slate-400 italic border-t border-gray-100 pt-2">{caseTimeline.disclaimer}</p>
                        </div>
                      )}
                    </div>
                  )}

                  {organizedFiles.length > 0 && (
                    <div className="space-y-4">
                      {organizedFiles.map((file) => {
                        const hasReport = file.analysisStatus === "completed" && file.analysisReport;
                        const report = file.analysisReport;

                        return (
                          <div 
                            key={file.id} 
                            className="bg-white rounded-xl border border-gray-100 p-5 text-left space-y-4 shadow-xs hover:shadow-md transition duration-200"
                          >
                            {/* File Card Top Row */}
                            <div className="flex flex-wrap justify-between items-start gap-3 border-b border-gray-100 pb-3">
                              <div>
                                <span className={`px-2 py-0.5 border text-[9px] font-bold rounded font-sans uppercase ${getCategoryColor(file.category)}`}>
                                  {file.category}
                                </span>
                                <h4 className="font-display font-bold text-gray-900 text-base mt-1 flex items-center gap-1.5">
                                  <span>{file.name}</span>
                                </h4>
                                <p className="text-[10px] font-sans text-slate-500 mt-0.5">
                                  Uploaded: {file.uploadedAt || "Not recorded"} • Size: {Number.isFinite(file.size) ? `${Math.round(file.size / 1024)} KB` : "Not recorded"}
                                </p>
                              </div>

                              <div className="flex items-center gap-2">
                                {/* Status badge */}
                                {file.analysisStatus === "completed" ? (
                                  <span className="bg-emerald-50 text-emerald-700 border border-emerald-200 px-2.5 py-1 rounded-md text-xs font-sans font-bold flex items-center gap-1">
                                    <Check className="w-3.5 h-3.5" /> Audited
                                  </span>
                                ) : file.analysisStatus === "analyzing" ? (
                                  <span className="bg-amber-50 text-amber-700 border border-amber-200 px-2.5 py-1 rounded-md text-xs font-sans font-bold flex items-center gap-1 animate-pulse">
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Analyzing…
                                  </span>
                                ) : file.analysisStatus === "failed" ? (
                                  <span className="bg-rose-50 text-rose-700 border border-rose-200 px-2.5 py-1 rounded-md text-xs font-sans font-bold flex items-center gap-1">
                                    <AlertTriangle className="w-3.5 h-3.5" /> Scan Failed
                                  </span>
                                ) : (
                                  <span className="bg-slate-100 text-slate-600 border border-slate-200 px-2.5 py-1 rounded-md text-xs font-sans font-bold flex items-center gap-1">
                                    <Clock className="w-3.5 h-3.5" /> Queued for Audit
                                  </span>
                                )}
        

                                {/* Quick selection button */}
                                <button
                                  type="button"
                                  onClick={() => {
                                    selectFileAndAlignMode(file.id, file.analysisReport);
                                    // Capture original document text for redaction
                                    if (file.content && typeof file.content === 'string') {
                                      try {
                                        const decoded = atob(file.content);
                                        setOriginalDocumentText(decoded.substring(0, 5000));
                                      } catch {
                                        setOriginalDocumentText(file.content.substring(0, 5000));
                                      }
                                    } else {
                                      setOriginalDocumentText("");
                                    }
                                  }}
                                  className="px-3 py-1 bg-slate-900 hover:bg-slate-800 text-white rounded-md text-xs font-semibold cursor-pointer transition"
                                >
                                  View Audit Details
                                </button>
                              </div>
                            </div>

                            {/* Live summary / analysis content if completed */}
                            {file.analysisStatus === "completed" && report ? (
                              <div className="space-y-4">
                                {/* Completeness & Summary Row */}
                                <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-center">
                                  {/* Score Circle Widget */}
                                  <div className="bg-slate-50 border border-slate-100 p-3 rounded-lg text-center flex flex-col items-center justify-center space-y-1">
                                    <div className="relative flex items-center justify-center w-12 h-12">
                                      <svg className="w-full h-full transform -rotate-90">
                                        <circle
                                          cx="24"
                                          cy="24"
                                          r="20"
                                          className="text-gray-100"
                                          strokeWidth="4"
                                          stroke="currentColor"
                                          fill="transparent"
                                        />
                                        <circle
                                          cx="24"
                                          cy="24"
                                          r="20"
                                          className={
                                            report.completenessScore >= 80 
                                              ? "text-emerald-500" 
                                              : report.completenessScore >= 60 
                                                ? "text-amber-500" 
                                                : "text-rose-500"
                                          }
                                          strokeWidth="4"
                                          strokeDasharray={2 * Math.PI * 20}
                                          strokeDashoffset={2 * Math.PI * 20 * (1 - report.completenessScore / 100)}
                                          strokeLinecap="round"
                                          stroke="currentColor"
                                          fill="transparent"
                                        />
                                      </svg>
                                      <span className="absolute text-xs font-sans font-bold text-gray-800">
                                        {report.completenessScore}%
                                      </span>
                                    </div>
                                    <span className="text-[10px] font-sans text-slate-500 uppercase font-bold leading-none">
                                      Evidentiary Weight
                                    </span>
                                  </div>

                                  {/* Executive Summary Paragraph */}
                                  <div className="md:col-span-3 space-y-1 bg-brand-50/20 border border-brand-100/40 p-3 rounded-lg">
                                    <span className="text-[10px] font-sans font-bold uppercase text-brand-800 tracking-wider flex items-center gap-1">
                                      <Sparkles className="w-3 h-3 text-brand-500" /> Executive File Summary:
                                    </span>
                                    <div className="text-xs text-slate-700 leading-relaxed font-sans font-normal italic">
                                      <FormattedReportText text={report.fileSummary || "Analysis complete. This document documents case-level protection assertions, statutory deadlines, or evidentiary statements needing legal review."} />
                                    </div>
                                  </div>
                                </div>

                                {/* Lawyer Case Brief Bullets */}
                                {report.lawyerCaseBrief && report.lawyerCaseBrief.length > 0 && (
                                  <div className="bg-slate-50 border border-slate-100 rounded-lg p-3.5 space-y-2">
                                    <div className="flex justify-between items-center border-b pb-1.5 border-slate-200">
                                      <span className="text-[10px] font-sans font-bold uppercase text-slate-700 tracking-wider flex items-center gap-1">
                                        <Briefcase className="w-3 h-3 text-slate-500" /> Lawyer Case Brief (Auto-Extracted):
                                      </span>
                                      
                                      <button
                                        type="button"
                                        onClick={() => {
                                          const isSaved = savedBriefs.some(
                                            b => b.documentId === file.id && 
                                            b.lawyerCaseBrief.join("\n") === report.lawyerCaseBrief.join("\n")
                                          );
                                          if (isSaved) {
                                            alert("Notice: This brief is already saved in your Briefs Archive!");
                                            return;
                                          }

                                          const newBrief: SavedBrief = {
                                            id: "brief-" + Date.now(),
                                            documentId: file.id,
                                            documentTitle: report.documentTitle || file.name,
                                            documentCategory: report.documentType || file.category,
                                            savedAt: new Date().toLocaleDateString(undefined, { 
                                              year: 'numeric', 
                                              month: 'short', 
                                              day: 'numeric', 
                                              hour: '2-digit', 
                                              minute: '2-digit' 
                                            }),
                                            lawyerCaseBrief: report.lawyerCaseBrief,
                                            notes: ""
                                          };

                                          setSavedBriefs(prev => [newBrief, ...prev]);
                                          alert("Success: This case brief has been archived in the Saved Briefs tab!");
                                        }}
                                        className="px-2 py-0.5 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 hover:text-emerald-800 rounded font-sans text-[10px] font-bold flex items-center gap-1 transition-colors cursor-pointer"
                                        title="Save this brief to the Saved Briefs Archive"
                                      >
                                        <Save className="w-2.5 h-2.5" /> Archive Brief
                                      </button>
                                    </div>
                                    <ul className="space-y-1.5 list-disc pl-4 text-xs text-slate-600 leading-normal">
                                      {report.lawyerCaseBrief.map((bullet: string, idx: number) => (
                                        <li key={idx} className="marker:text-slate-400 font-normal">
                                          <FormattedReportText text={bullet} />
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                  )}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* TAB 2: MULTI-FILE CASE CHAT (RAG) */}
            {/* BUG FOUND IN AUDIT: this tab's button (and claudeFocus, chatInput, isRAGQuerying,
                executeRAGQuery, triggerSampleRAGQuery, chatBottomRef, ragChatMessages) were all
                fully wired up, but no JSX ever rendered when activeTab === "rag-chat" — clicking
                the tab just showed a blank panel. Rebuilt the chat UI these were clearly built to
                drive. */}
            {activeTab === "rag-chat" && (
              <div className="h-full flex flex-col bg-white rounded-2xl border border-gray-100 shadow-xs overflow-hidden">
                <div className="p-4 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3 bg-slate-50">
                  <div>
                    <h4 className="font-display font-bold text-gray-900 text-sm flex items-center gap-1.5">
                      <MessageSquare className="w-4 h-4 text-brand-600" /> Multi-File Case Assistant
                    </h4>
                    <p className="text-[11px] text-slate-500 mt-0.5 max-w-md">
                      Ask questions across every file in your Case Cabinet. Answers cite the specific source file and remember the conversation so far.
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[9px] font-sans text-slate-500 uppercase font-bold">Focus:</span>
                    <select
                      value={claudeFocus}
                      onChange={(e) => setClaudeFocus(e.target.value)}
                      className="text-[10px] font-sans border border-slate-200 rounded px-2 py-1 bg-white outline-none cursor-pointer"
                    >
                      <option value="legal-auditor">Statutory Compliance Audit</option>
                      <option value="family-advocate">Empathetic Family Advocacy</option>
                      <option value="evidentiary-auditor">Evidentiary Auditing</option>
                    </select>
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-slate-50/30 max-h-[520px] min-h-[320px]">
                  {ragChatMessages.map((msg) => (
                    <div key={msg.id} className={`flex flex-col ${msg.sender === "user" ? "items-end" : "items-start"}`}>
                      <div className={`max-w-[85%] rounded-2xl p-3 text-xs leading-relaxed ${
                        msg.sender === "user"
                          ? "bg-brand-900 text-white rounded-tr-none"
                          : "bg-white border border-slate-200 text-slate-800 rounded-tl-none"
                      }`}>
                        <p className="whitespace-pre-wrap">{msg.text}</p>
                        {msg.citations && msg.citations.length > 0 && (
                          <div className="mt-2 pt-2 border-t border-slate-100 flex flex-wrap gap-1.5">
                            {msg.citations.map((c, i) => (
                              <span key={i} className="text-[9px] font-sans bg-brand-50 text-brand-700 px-1.5 py-0.5 rounded border border-brand-100">
                                {c.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <span className="text-[8.5px] text-slate-400 mt-1 font-sans px-1">{msg.timestamp}</span>
                    </div>
                  ))}
                  {isRAGQuerying && (
                    <div className="flex items-center gap-2 text-xs text-slate-400">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" /> Synthesizing an answer across your case files...
                    </div>
                  )}
                  <div ref={chatBottomRef} />
                </div>

                <div className="px-4 py-2 border-t border-slate-100 flex gap-1.5 overflow-x-auto">
                  {[
                    "What CYFSA sections apply to this case?",
                    "Are there any hearsay statements I should challenge?",
                    "Summarize the timeline across all my documents.",
                  ].map((q, i) => (
                    <button
                      key={i}
                      type="button"
                      disabled={isRAGQuerying}
                      onClick={() => triggerSampleRAGQuery(q)}
                      className="shrink-0 px-2.5 py-1 text-[10px] font-semibold text-slate-700 bg-slate-100 hover:bg-brand-50 hover:text-brand-900 border border-slate-200 rounded-full whitespace-nowrap disabled:opacity-50 cursor-pointer transition-colors"
                    >
                      {q}
                    </button>
                  ))}
                </div>

                <form
                  onSubmit={(e) => { e.preventDefault(); executeRAGQuery(); }}
                  className="p-3 border-t border-slate-100 flex items-center gap-2 bg-white"
                >
                  <input
                    type="text"
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    disabled={isRAGQuerying}
                    placeholder={organizedFiles.length > 0 ? "Ask about your case files..." : "Upload documents first, then ask a question..."}
                    className="flex-1 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs outline-none focus:ring-1 focus:ring-brand-500 disabled:opacity-75"
                  />
                  <button
                    type="submit"
                    disabled={isRAGQuerying || !chatInput.trim()}
                    className="p-2 bg-brand-950 hover:bg-slate-900 disabled:bg-slate-200 text-white rounded-xl flex items-center justify-center cursor-pointer shrink-0"
                  >
                    <Send className="w-4 h-4" />
                  </button>
                </form>
              </div>
            )}

            {/* TAB 3: SAVED BRIEFS ARCHIVE */}
            {/* BUG FOUND IN AUDIT: same problem as the rag-chat tab above — savedBriefs,
                setSavedBriefs, and every "Archive Brief" button throughout this file wrote into
                this state, but nothing ever rendered it back when activeTab === "saved-briefs". */}
            {activeTab === "saved-briefs" && (
              <div className="space-y-4">
                {savedBriefs.length === 0 ? (
                  <div className="bg-slate-50 border border-dashed border-gray-200 rounded-2xl p-12 text-center space-y-3">
                    <Briefcase className="w-12 h-12 text-slate-300 mx-auto" />
                    <h4 className="font-display font-semibold text-gray-700 text-sm">No Saved Briefs Yet</h4>
                    <p className="text-xs text-slate-500 max-w-sm mx-auto">
                      Archive a Lawyer Case Brief from any analyzed document's audit results to see it here.
                    </p>
                  </div>
                ) : (
                  savedBriefs.map((brief) => (
                    <div key={brief.id} className="bg-white rounded-2xl border border-gray-100 p-5 space-y-3 shadow-xs">
                      <div className="flex justify-between items-start gap-3 border-b border-gray-100 pb-3">
                        <div>
                          <span className="text-[9px] font-sans font-bold uppercase text-brand-700 bg-brand-50 px-2 py-0.5 rounded border border-brand-100">
                            {brief.documentCategory}
                          </span>
                          <h4 className="font-display font-bold text-gray-900 text-sm mt-1">{brief.documentTitle}</h4>
                          <span className="text-[10px] text-slate-400 font-sans block mt-0.5">Saved {brief.savedAt}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setSavedBriefs(prev => prev.filter(b => b.id !== brief.id))}
                          className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-colors cursor-pointer"
                          title="Delete this saved brief"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                      <ul className="space-y-1.5 list-disc pl-4 text-xs text-slate-600 leading-normal">
                        {brief.lawyerCaseBrief.map((bullet, idx) => (
                          <li key={idx}>
                            <FormattedReportText text={bullet} />
                          </li>
                        ))}
                      </ul>
                      <textarea
                        value={brief.notes || ""}
                        onChange={(e) => {
                          const text = e.target.value;
                          setSavedBriefs(prev => prev.map(b => b.id === brief.id ? { ...b, notes: text } : b));
                        }}
                        placeholder="Add your own notes about this brief..."
                        rows={2}
                        className="w-full text-xs bg-slate-50 border border-slate-200 rounded-lg p-2 outline-none focus:ring-1 focus:ring-brand-500"
                      />
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      {/* Confirm Modal */}
      <AnimatePresence>
        {confirmModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-white/60 backdrop-blur-sm z-[100] flex items-center justify-center p-4"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-white rounded-2xl p-6 max-w-sm w-full shadow-2xl border border-slate-100"
            >
              <h3 className="text-lg font-bold text-slate-800 mb-2">{confirmModal.message}</h3>
              {confirmModal.description && (
                <p className="text-sm text-slate-500 mb-6">{confirmModal.description}</p>
              )}
              <div className="flex gap-3 justify-end">
                <button
                  onClick={() => setConfirmModal(null)}
                  className="px-4 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-50 rounded-xl transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    confirmModal.onConfirm();
                    setConfirmModal(null);
                  }}
                  className="px-4 py-2 text-sm font-semibold bg-rose-600 hover:bg-rose-700 text-white rounded-xl transition-colors shadow-sm cursor-pointer"
                >
                  Confirm
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Legislative Citation Verification Modal */}
      {/* BUG FOUND IN AUDIT: every "Verify Law: ... ↗" button throughout the audit report calls
          openLegislativeReference(), which sets activeLegislativeCitation — but nothing ever
          rendered a modal reading that state back, so clicking those buttons silently did
          nothing. The modal now reads its text from statuteDetailsFor() in statuteReference.ts. */}
      {activeLegislativeCitation && (
        <div
          className="fixed inset-0 z-[110] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setActiveLegislativeCitation(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-lg w-full shadow-2xl p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            {(() => {
              const details = statuteDetailsFor(activeLegislativeCitation);
              return (
                <>
                  <div className="flex justify-between items-start gap-3 border-b border-gray-100 pb-3">
                    <div>
                      <h3 className="font-display font-bold text-gray-900 text-base">{details.title}</h3>
                      <p className="text-xs text-slate-500 mt-0.5">{details.subtitle}</p>
                    </div>
                    <button
                      onClick={() => setActiveLegislativeCitation(null)}
                      className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-400 hover:text-slate-700 cursor-pointer shrink-0"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  {details.exactText && (
                    <div className="bg-slate-50 border border-slate-100 rounded-xl p-3.5 text-xs text-slate-800 leading-relaxed font-sans italic">
                      {details.exactText}
                    </div>
                  )}
                  <p className="text-xs text-slate-600 leading-relaxed">{details.explanation}</p>
                  {details.exactText && (
                    <a
                      href={STATUTE_ROOT_URL}
                      target="_blank"
                      rel="noreferrer"
                      className="w-full inline-flex items-center justify-center gap-2 py-2.5 bg-brand-600 hover:bg-brand-700 text-white rounded-xl text-xs font-bold transition-colors"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      View Official Ontario e-Laws Source
                    </a>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* Accessible Text-to-Speech Narration Player Bar (renders when active) */}
      <NarrationBar />

    </div>
  );
}
