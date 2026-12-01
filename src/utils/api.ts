import { auth } from "./firebase";
import { getUserKey } from "./storage";

/**
 * Robust API helper that routes relative routes correctly, and attaches
 * identity headers every request needs for the paywall:
 *  - Authorization: Bearer <Firebase ID token>, if a parent is signed in
 *    (this is how the server knows *who* is asking, for the free-tier count)
 *  - X-PS-Session: <paid session token>, if one is stored locally (Pro/Premium
 *    unlock — takes priority over the free-tier check server-side)
 * Both are safe to send on every request; routes that don't care simply
 * ignore them.
 */
export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);

  try {
    const user = auth.currentUser;
    if (user) {
      const idToken = await user.getIdToken();
      headers.set("Authorization", `Bearer ${idToken}`);
    }
  } catch (e) {
    console.warn("Failed to attach Firebase ID token to request:", e);
  }

  try {
    const sessionToken = localStorage.getItem(getUserKey("ps_session_token") || "ps_session_token");
    if (sessionToken) headers.set("X-PS-Session", sessionToken);
  } catch (e) {
    console.warn("Failed to attach session token to request:", e);
  }

  try {
    return await fetch(input, { ...init, headers, signal: init?.signal ?? AbortSignal.timeout(input.includes('/api/extract-text') ? 180_000 : /^\/api\/(?:deep-scan|analyze)(?:\/|$|\?)/.test(input) ? 360_000 : 240_000) });
  } catch (error: any) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new ApiResponseError('The request timed out. Your document is safe. Reconnect to the existing analysis before starting another.', 504, 'REQUEST_TIMEOUT', false);
    }
    throw new ApiResponseError('The secure connection was interrupted. Your document is safe. Reconnect to the existing analysis before starting another.', 0, 'NETWORK_ERROR', false);
  }
}

/** Error thrown by safeReadJson for a non-2xx or non-JSON response. */
export class ApiResponseError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly retryable: boolean;
  readonly isRateLimit: boolean;
  constructor(message: string, status: number, code: string | null, retryable: boolean, isRateLimit = false) {
    super(message);
    this.name = "ApiResponseError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.isRateLimit = isRateLimit;
  }
}

/**
 * Safely parses the JSON response. A non-2xx response throws an ApiResponseError that keeps the
 * server's status, machine-readable `code` and `retryable` flag, so callers can tell "sign in" /
 * "free limit reached" (never worth retrying) apart from a temporary outage. A non-JSON response
 * (typically a gateway timeout page) is reported as a readable message, never raw HTML.
 */
export async function safeReadJson(response: Response): Promise<any> {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    await response.text().catch(() => "");
    const status = response.status;
    const message =
      status === 504 || status === 502
        ? "The server took too long to respond. Your document is safe - please try again in a moment."
        : status >= 500
          ? `The server is temporarily unavailable (${status}). Your document is safe - please try again in a moment.`
          : `Unexpected server response (${status}).`;
    throw new ApiResponseError(message, status, null, status >= 500 || status === 408);
  }
  let data: any;
  try { data = await response.json(); }
  catch { throw new ApiResponseError('The server returned an incomplete response. Your document is safe.', response.status, 'INVALID_JSON_RESPONSE', response.status >= 500); }
  if (!response.ok) {
    const status = response.status;
    const retryable = typeof data?.retryable === "boolean" ? data.retryable : status >= 500 || status === 429 || status === 408;
    throw new ApiResponseError(
      data?.error || `Server error (${status})`,
      status,
      typeof data?.code === "string" ? data.code : null,
      retryable,
      status === 429 || data?.isRateLimit === true
    );
  }
  return data;
}

/** Reads legacy JSON/SSE analyzer replies and follows the same authenticated job after HTTP 202. */
export async function readAnalysisResponse(
  response: Response,
  callbacks?: AnalysisStreamCallbacks,
  options: { isCancelled?: () => boolean; intervalMs?: number; maxWaitMs?: number; fetcher?: (input: string, init?: RequestInit) => Promise<Response> } = {},
): Promise<any> {
  if ((response.headers.get('content-type') || '').includes('text/event-stream')) {
    return readAnalysisEventStream(response, callbacks);
  }
  const data = await safeReadJson(response);
  if (response.status !== 202) return data;
  if (typeof data?.jobId !== 'string') throw new ApiResponseError('The queued analysis response did not include a job ID.', 502, 'INVALID_QUEUE_RESPONSE', true);
  const outcome = await pollAnalysisJob(data.jobId, {
    isCancelled: options.isCancelled,
    intervalMs: options.intervalMs,
    maxWaitMs: options.maxWaitMs,
    fetcher: options.fetcher,
    onProgress: (job) => callbacks?.onStage?.(job.currentStage || job.status, job.percent ?? (job.status === 'completed' ? 100 : 35), job.message || (job.status === 'completed' ? 'Report is ready.' : 'Analysis is running.')),
  });
  if (outcome.status === 'completed') {
    callbacks?.onComplete?.(outcome.report);
    return outcome.report;
  }
  const failure = outcome.error;
  callbacks?.onError?.({ code: failure.code, message: failure.message, statusCode: failure.statusCode, retryable: failure.retryable });
  throw new ApiResponseError(failure.message, failure.statusCode, failure.code, failure.retryable);
}

export interface AnalysisStreamCallbacks {
  onStage?: (stage: string, percent: number, message: string) => void;
  onSection?: (section: string, data: any) => void;
  onHeartbeat?: (data: { requestId?: string; elapsedMs?: number }) => void;
  onComplete?: (report: any, credits?: any) => void;
  onError?: (error: { code: string; message: string; statusCode: number; retryable: boolean }) => void;
}

/**
 * Reads real-time progress events from the Server-Sent Events (SSE) stream returned by /api/analyze.
 * Automatically decodes chunked transfer, dispatches stage callbacks, and resolves with the verified report.
 */
export async function readAnalysisEventStream(
  response: Response,
  callbacks?: AnalysisStreamCallbacks,
  options?: { inactivityTimeoutMs?: number; maxDurationMs?: number }
): Promise<any> {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    return safeReadJson(response);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Unable to establish streaming connection.");
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let finalReport: any = null;
  // Cloudflare can be silent during long model calls; avoid false 45-second disconnects.
  // The overall cap sits above the server's 300 s function limit.
  const inactivityTimeoutMs = options?.inactivityTimeoutMs ?? 280000;
  const maxDurationMs = options?.maxDurationMs ?? 330000;
  const startOverall = Date.now();

  while (true) {
    if (Date.now() - startOverall > maxDurationMs) {
      throw streamInterrupted();
    }

    let timeoutId: any;
    const timeoutPromise = new Promise<{ done: boolean; value: undefined }>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(streamInterrupted());
      }, inactivityTimeoutMs);
    });

    let readResult: ReadableStreamReadResult<Uint8Array>;
    try {
      readResult = await Promise.race([reader.read(), timeoutPromise]);
    } catch (e) {
      if (e instanceof ApiResponseError) throw e;
      throw streamInterrupted(); // network dropped mid-stream
    } finally {
      clearTimeout(timeoutId);
    }

    const { done, value } = readResult;
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split("\n\n");
    buffer = events.pop() || "";

    for (const rawEvent of events) {
      const lines = rawEvent.split("\n").map(line => line.trimEnd());
      const eventName = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
      const dataText = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (!dataText) continue; // heartbeat or comment
      let payload: any;
      try {
        payload = JSON.parse(dataText);
      } catch {
        console.warn("Ignoring malformed analysis SSE payload.");
        continue;
      }
      // Cloudflare Pages emits named SSE events with raw payloads. Legacy API
      // emits unnamed events with a 'type' discriminator. Support both.
      const type = eventName || payload.type;
      if (type === "stage") {
        callbacks?.onStage?.(payload.stage, payload.percent, payload.message);
      } else if (type === "section") {
        const section = payload.section;
        callbacks?.onSection?.(section, payload.data ?? payload);
      } else if (type === "heartbeat") {
        callbacks?.onHeartbeat?.(payload);
      } else if (type === "complete") {
        finalReport = payload.report ?? payload;
        callbacks?.onComplete?.(finalReport, payload.credits);
      } else if (type === "error") {
        callbacks?.onError?.({
          code: payload.code,
          message: payload.error ?? payload.message,
          statusCode: payload.statusCode ?? 500,
          retryable: payload.retryable ?? true,
        });
        throw new ApiResponseError(
          payload.error || payload.message || "Analysis failed.",
          payload.statusCode || 500,
          payload.code || "AI_ERROR",
          payload.retryable ?? true,
          payload.statusCode === 429
        );
      }
    }
  }

  if (!finalReport) {
    throw streamInterrupted();
  }
  return finalReport;
}

/**
 * The live progress connection ended before the result arrived. The analysis may still be running
 * (or finished) on the server, so callers recover it with pollAnalysisJob - they must not start a
 * second analysis, and must not claim nothing was charged, because the server may yet complete it.
 */
export const STREAM_INTERRUPTED = "STREAM_INTERRUPTED";
function streamInterrupted(): ApiResponseError {
  return new ApiResponseError(
    "The live progress connection was interrupted. Checking whether your analysis finished on the server...",
    0,
    STREAM_INTERRUPTED,
    false
  );
}

export interface AnalysisJobSnapshot {
  jobId: string;
  status: "pending" | "queued" | "running" | "analyzing" | "completed" | "failed" | "timed_out";
  currentStage?: string;
  percent?: number;
  message?: string;
  sections?: Record<string, any>;
  sectionsTotal?: number;
  report?: any;
  error?: { code: string; message: string; statusCode: number; retryable: boolean };
}

export type AnalysisJobOutcome =
  | { status: "completed"; report: any }
  | { status: "failed"; error: { code: string; message: string; statusCode: number; retryable: boolean } };

/**
 * Follows a server-side analysis job until it completes or fails, reporting real progress from the
 * persisted job record. Used after a dropped stream and after a page reload; it never starts or
 * pays for a new analysis. Gives up (throwing ApiResponseError) only when the job cannot exist any
 * more: never created, the account is signed out, or it outlived the server's time limit.
 */
/** Polling interval while the server reports the job as actively running: completion is noticed within about 1 s. */
export const ACTIVE_JOB_POLL_MS = 1000;

interface JobStatusRead {
  status: number;
  ok: boolean;
  body: any;
}

// One status request per job at a time: a second poller of the same job (another tab view, a recovery
// path) shares the in-flight read instead of doubling the load.
const inFlightJobReads = new WeakMap<object, Map<string, Promise<JobStatusRead>>>();

function readJobStatus(
  fetcher: (input: string, init?: RequestInit) => Promise<Response>,
  jobId: string,
  timeoutMs: number
): Promise<JobStatusRead> {
  let reads = inFlightJobReads.get(fetcher);
  if (!reads) {
    reads = new Map();
    inFlightJobReads.set(fetcher, reads);
  }
  const existing = reads.get(jobId);
  if (existing !== undefined) return existing;
  const read = (async () => {
    const res = await fetcher(`/api/analyze/job/${encodeURIComponent(jobId)}`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = res.status === 404 ? null : await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, body };
  })();
  reads.set(jobId, read);
  const clear = () => {
    if (reads.get(jobId) === read) reads.delete(jobId);
  };
  read.then(clear, clear);
  return read;
}

export async function pollAnalysisJob(
  jobId: string,
  options: {
    onProgress?: (job: AnalysisJobSnapshot) => void;
    isCancelled?: () => boolean;
    intervalMs?: number;
    maxWaitMs?: number;
    /** How long status reads may keep failing transiently before polling gives up (default 5 minutes). */
    outageToleranceMs?: number;
    /** Consecutive ANALYSIS_PERSISTENCE_FAILED answers before polling stops (default 8). */
    persistenceFailureLimit?: number;
    /** Request function; defaults to apiFetch (which attaches the caller's identity headers). */
    fetcher?: (input: string, init?: RequestInit) => Promise<Response>;
  } = {}
): Promise<AnalysisJobOutcome> {
  const fetcher = options.fetcher ?? apiFetch;
  const intervalMs = options.intervalMs ?? 3000;
  // 30 minutes. A Forensic run that completed on the server took 18 min 47 s (2026-11-26, four attempts); the previous
  // 6-minute limit stopped polling a job that was still finishing. The server marks a job timed_out at its own limit,
  // so this cap only bounds how long the browser keeps asking.
  const maxWaitMs = options.maxWaitMs ?? 30 * 60 * 1000;
  const started = Date.now();
  let notFoundCount = 0;
  let networkFailures = 0;
  let transientFailures = 0;
  // The server answers ANALYSIS_PERSISTENCE_FAILED when the job is complete but its saved report cannot be loaded.
  // Retrying helps only briefly, so the wait ends after a bounded number of these instead of running to the window.
  const persistenceFailureLimit = options.persistenceFailureLimit ?? 8;
  let persistenceFailures = 0;
  let quietPolls = 0;
  // The server finishes an accepted analysis whether or not the browser is watching (2026-11-28 incident: the report
  // was saved 36 s after this page stopped polling). Transient status or network failures therefore never end the wait
  // on a count: polling continues (backing off) until 5 minutes have passed without one successful status read.
  // Answers marked retryable:false, sign-in and ownership errors still stop at once.
  const OUTAGE_TOLERANCE_MS = options.outageToleranceMs ?? 5 * 60 * 1000;
  let lastSuccessfulRead = Date.now();
  const outageExceeded = () => Date.now() - lastSuccessfulRead > OUTAGE_TOLERANCE_MS;
  // A frozen tab or sleeping device runs no timers (2026-11-28 incident: status reads stopped at 21:07:01 and the
  // terminal failure saved at 21:30:08 was never read). When the page becomes visible, is restored or comes back
  // online, the current wait ends early so the next read happens at once.
  let wake: (() => void) | null = null;
  const onResume = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    wake?.();
  };
  const sleep = (ms: number) => new Promise<void>((r) => {
    const timer = setTimeout(() => { wake = null; r(); }, ms);
    wake = () => { clearTimeout(timer); wake = null; r(); };
  });
  // Exponential backoff with jitter, capped, and never past the overall wait limit.
  const backoff = (attempt: number, capMs: number) => {
    const base = Math.min(capMs, intervalMs * 2 ** Math.max(0, attempt - 1));
    const jittered = base * (0.8 + Math.random() * 0.4);
    return Math.max(1, Math.min(jittered, maxWaitMs - (Date.now() - started)));
  };
  const hasDocument = typeof document !== "undefined";
  const hasWindow = typeof window !== "undefined";
  if (hasDocument) document.addEventListener("visibilitychange", onResume);
  if (hasWindow) {
    window.addEventListener("online", onResume);
    window.addEventListener("pageshow", onResume);
  }
  try {
    return await followJob();
  } finally {
    if (hasDocument) document.removeEventListener("visibilitychange", onResume);
    if (hasWindow) {
      window.removeEventListener("online", onResume);
      window.removeEventListener("pageshow", onResume);
    }
  }

  async function followJob(): Promise<AnalysisJobOutcome> {
  // The wait window can pass while the page is not running at all. One status read is made after it passes, so a
  // job that completed or failed meanwhile is reported as such rather than as RECOVERY_TIMEOUT.
  let finalReadDone = false;
  while (true) {
    if (options.isCancelled?.()) throw new ApiResponseError("Cancelled.", 0, "CANCELLED", false);
    const windowPassed = Date.now() - started > maxWaitMs;
    if (windowPassed && !finalReadDone) {
      finalReadDone = true;
    } else if (windowPassed) {
      throw new ApiResponseError(
        "We couldn't confirm whether this analysis finished. Your document is safe. Check your saved reports, or reconnect to this analysis.",
        504,
        "RECOVERY_TIMEOUT",
        true
      );
    }
    let res: JobStatusRead;
    try {
      const remainingMs = maxWaitMs - (Date.now() - started);
      res = await readJobStatus(fetcher, jobId, remainingMs > 0 ? Math.max(1, Math.min(20_000, remainingMs)) : 20_000);
      networkFailures = 0;
    } catch {
      ++networkFailures;
      if (outageExceeded()) {
        throw new ApiResponseError(
          "We lost the connection while checking your analysis. Your document is safe - please check your connection and reopen this page.",
          0,
          "NETWORK_ERROR",
          true
        );
      }
      await sleep(backoff(networkFailures, 30_000));
      continue;
    }
    if (res.status === 401) {
      throw new ApiResponseError("Please sign in again to see this analysis.", 401, "SIGN_IN_REQUIRED", false);
    }
    if (res.status === 403) {
      throw new ApiResponseError("This analysis belongs to a different account.", 403, "FORBIDDEN", false);
    }
    if (res.status === 404) {
      // The record may not be written yet right after the request starts; then it truly does not exist.
      notFoundCount++;
      transientFailures = 0;
      lastSuccessfulRead = Date.now(); // the service answered; the record is just not written yet
      // A 404/pending result is normal while Cloudflare has not yet saved
      // the completed job. Never infer failure or start a new analysis here.
      await sleep(backoff(++quietPolls, 15_000));
      continue;
    }
    if (!res.ok) {
      const failure = res.body as { code?: unknown; error?: unknown; retryable?: unknown } | null;
      const code = typeof failure?.code === "string" ? failure.code : `HTTP_${res.status}`;
      const transientStatus = res.status === 408 || res.status === 429 || res.status >= 500;
      if (code === "ANALYSIS_PERSISTENCE_FAILED") {
        ++persistenceFailures;
        if (persistenceFailures >= persistenceFailureLimit) {
          throw new ApiResponseError(
            "Your analysis finished, but its saved report could not be loaded. Your document is safe. Reopen this analysis from your saved reports in a few minutes.",
            res.status,
            code,
            true
          );
        }
      }
      // The server said retrying cannot help (for example a missing server credential), or the request
      // itself is wrong: stop now instead of polling until the wait limit.
      if (failure?.retryable === false || !transientStatus) {
        throw new ApiResponseError(
          "We can't check this analysis right now. Your document is safe. Please try again later or contact support.",
          res.status,
          code,
          false
        );
      }
      ++transientFailures;
      if (outageExceeded()) {
        throw new ApiResponseError(
          "We couldn't confirm whether this analysis finished because the status service is unavailable. Your document is safe. Reconnect to this analysis shortly.",
          res.status,
          code,
          true
        );
      }
      await sleep(backoff(transientFailures, 30_000));
      continue;
    }
    transientFailures = 0;
    persistenceFailures = 0;
    lastSuccessfulRead = Date.now();
    const job = res.body as AnalysisJobSnapshot | null;
    if (job?.status === "completed" && job.report) return { status: "completed", report: job.report };
    if (job?.status === "failed" || job?.status === "timed_out") {
      // A stopped analysis is reported with its reason, and the caller decides whether to start it again.
      return {
        status: "failed",
        error: job.error || { code: "INTERNAL_ANALYSIS_ERROR", message: "The analysis could not be completed.", statusCode: 500, retryable: true },
      };
    }
    if (job?.status === "pending") {
      notFoundCount++;
      // A 404/pending result is normal while Cloudflare has not yet saved
      // the completed job. Never infer failure or start a new analysis here.
      await sleep(backoff(++quietPolls, 5_000));
      continue;
    }
    if (job) options.onProgress?.(job);
    // While the job is actively running, check about once a second (with jitter) so completion is noticed within
    // ~1 s; a 5 s cap added up to 5 s to every queued analysis (99.4 s executor vs 110.5 s seen by the browser).
    quietPolls = 0;
    await sleep(Math.max(1, Math.min(Math.min(intervalMs, ACTIVE_JOB_POLL_MS) * (0.9 + Math.random() * 0.2), maxWaitMs - (Date.now() - started))));
  }
  }
}
