import React, { useEffect, useState } from "react";
import { apiFetch } from "../utils/api";
import { defaultJobStore, flushQueue, retryFailedJobs, type FlushResult, type JobStore } from "../utils/caseWorkspace/durableQueue";
import { browserSyncStorage } from "../utils/caseWorkspace/syncClient";

const EMPTY: FlushResult = { saved: 0, waiting: 0, failed: 0, persistence: "durable" };

/** Shows whether the documents from completed analyses have reached the case, and retries what has not. */
export default function CaseSaveStatus() {
  const [store, setStore] = useState<JobStore | null>(null);
  const [counts, setCounts] = useState<FlushResult>(EMPTY);
  const [durable, setDurable] = useState(true);
  const [busy, setBusy] = useState(false);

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
    void defaultJobStore().then(async current => {
      if (!alive) return;
      setStore(current);
      setDurable(current.persistence === "durable");
      await flush(current);
    });
    const online = () => { void defaultJobStore().then(current => flush(current)); };
    window.addEventListener("online", online);
    return () => { alive = false; window.removeEventListener("online", online); };
    // flush is stable for the lifetime of this mount; the store is loaded once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!store) return null;
  const { saved, waiting, failed } = counts;
  return (
    <section aria-label="Document save status" className="mb-4 rounded-lg border border-slate-200 bg-white p-3 text-sm space-y-2">
      {failed > 0 && <p role="alert">
        {failed} item{failed === 1 ? "" : "s"} from your documents could not be saved to your case. Nothing has been deleted; the items are kept here.{" "}
        <button type="button" disabled={busy} className="underline font-semibold"
          onClick={async () => { await retryFailedJobs(store); await flush(store); }}>Retry</button>
      </p>}
      {waiting > 0 && <p role="status">Saving {waiting} item{waiting === 1 ? "" : "s"} to your case. They will be retried automatically.</p>}
      {waiting === 0 && failed === 0 && saved > 0 && <p role="status">Your documents and analysis results are saved to your case.</p>}
      {!durable && <p>This browser cannot keep documents waiting across a reload. Keep this page open until they are saved.</p>}
    </section>
  );
}
