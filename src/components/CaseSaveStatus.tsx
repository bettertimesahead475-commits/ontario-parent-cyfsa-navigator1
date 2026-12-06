import React, { useEffect, useState } from "react";
import { apiFetch } from "../utils/api";
import {
  defaultJobStore, discardLegacySyncQueue, flushQueue, inspectLegacySyncQueue, retryFailedJobs,
  type FlushResult, type JobStore, type LegacyQueueSummary,
} from "../utils/caseWorkspace/durableQueue";
import { browserSyncStorage } from "../utils/caseWorkspace/syncClient";

const EMPTY: FlushResult = { saved: 0, waiting: 0, failed: 0, persistence: "durable" };

/** Shows whether the documents from completed analyses have reached the case, and retries what has not. */
export default function CaseSaveStatus() {
  const [store, setStore] = useState<JobStore | null>(null);
  const [counts, setCounts] = useState<FlushResult>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [legacy, setLegacy] = useState<LegacyQueueSummary>({ present: false, entries: null });

  async function flush(current: JobStore) {
    setBusy(true);
    try {
      setCounts(await flushQueue(current, { apiFetch, storage: browserSyncStorage }));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    let alive = true;
    setLegacy(inspectLegacySyncQueue(browserSyncStorage));
    void defaultJobStore().then(async current => {
      if (!alive) return;
      setStore(current);
      await flush(current);
    });
    const online = () => { void defaultJobStore().then(current => flush(current)); };
    window.addEventListener("online", online);
    return () => { alive = false; window.removeEventListener("online", online); };
    // flush is stable for the lifetime of this mount; the store is loaded once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!store) return null;
  const { saved, waiting, failed, persistence } = counts;
  // Taken from the latest flush, not from mount: a store can fall back to memory part way through a session.
  const memoryOnly = persistence === "memory" && (waiting > 0 || failed > 0);
  return (
    <section aria-label="Document save status" className="mb-4 rounded-lg border border-slate-200 bg-white p-3 text-sm space-y-2">
      {memoryOnly && <p role="alert" data-testid="memory-only-warning">
        This browser is not keeping pending documents safely. If this page is closed or refreshed, the {waiting + failed} item{waiting + failed === 1 ? "" : "s"} still
        waiting will be lost and will need to be uploaded again. Keep this page open until they are saved.{" "}
        <button type="button" disabled={busy} className="underline font-semibold"
          onClick={async () => { await flush(store); }}>Try saving again</button>
      </p>}
      {failed > 0 && <p role="alert">
        {failed} result{failed === 1 ? "" : "s"} could not be saved to Case Workspace. Your report and documents are still kept in this browser, and nothing has been deleted.{" "}
        <button type="button" disabled={busy} className="underline font-semibold"
          onClick={async () => { await retryFailedJobs(store); await flush(store); }}>Retry</button>
      </p>}
      {waiting > 0 && <p role="status">Saving {waiting} item{waiting === 1 ? "" : "s"} to your case. They will be retried automatically.</p>}
      {waiting === 0 && failed === 0 && saved > 0 && <p role="status">Your documents and analysis results are saved to your case.</p>}
      {legacy.present && <p data-testid="legacy-queue-notice">
        Older unsaved results from a previous version of this site were found in this browser{legacy.entries !== null ? ` (${legacy.entries} item${legacy.entries === 1 ? "" : "s"})` : ""}.
        They are not linked to any account and have not been sent anywhere. Nothing is moved to your case.{" "}
        <button type="button" className="underline font-semibold"
          onClick={() => { if (discardLegacySyncQueue(browserSyncStorage)) setLegacy({ present: false, entries: null }); }}>
          Delete them from this browser
        </button>
      </p>}
    </section>
  );
}
