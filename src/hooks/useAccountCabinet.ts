import { useEffect, useRef, useState } from 'react';
import { auth } from '../utils/firebase';
import { apiFetch } from '../utils/api';
import { browserSyncStorage, canAttachOriginal, type SyncStorage } from '../utils/caseWorkspace/syncClient';
import { attachOriginalToWorkspace, syncAnalysisToWorkspace } from '../utils/caseWorkspace/durableQueue';
import {
  loadAccountDocuments, markMoved, planMove, type CabinetFile, type LoadedDocument, type MoveJob,
} from '../utils/caseWorkspace/accountCabinet';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface AccountCabinetDeps {
  uid: () => string | null;
  apiFetch: Fetch;
  storage: SyncStorage;
  attach: (input: NonNullable<MoveJob['attach']>) => void;
  sync: (input: { mode: 'basic' | 'deep'; report: Record<string, any>; text: string }) => void;
}

const defaultDeps = (): AccountCabinetDeps => ({
  uid: () => auth.currentUser?.uid ?? null,
  apiFetch,
  storage: browserSyncStorage,
  attach: input => attachOriginalToWorkspace(input, apiFetch),
  sync: input => syncAnalysisToWorkspace(input, apiFetch),
});

export interface AccountCabinetState {
  status: 'idle' | 'loading' | 'done' | 'failed';
  /** Documents added to this browser from the account. */
  added: number;
  /** Documents this browser handed to the account for saving. */
  moving: number;
  /** Documents the account holds that could not be opened this time. */
  unreadable: number;
}

/**
 * Runs the account sync once per signed-in account: loads the account's documents this browser lacks, then hands
 * this browser's own documents to the save queue. Pure logic for both lives in accountCabinet.ts.
 */
export async function runAccountCabinetSync(
  deps: AccountCabinetDeps,
  current: { files: CabinetFile[]; deepReports: Record<string, unknown> },
  onLoaded: (documents: LoadedDocument[], caseId: string) => void,
): Promise<AccountCabinetState> {
  const uid = deps.uid();
  if (!uid) return { status: 'idle', added: 0, moving: 0, unreadable: 0 };
  const outcome = await loadAccountDocuments(deps.apiFetch, deps.storage, current.files);
  if (outcome.status === 'failed') return { status: 'failed', added: 0, moving: 0, unreadable: 0 };
  // The account may have changed while the requests ran; never mix one account's documents into another's cabinet.
  if (deps.uid() !== uid) return { status: 'idle', added: 0, moving: 0, unreadable: 0 };
  const documents = outcome.status === 'loaded' ? outcome.documents : [];
  // The case they were saved under, not whichever case this browser happens to have selected.
  if (outcome.status === 'loaded' && documents.length) onLoaded(documents, outcome.caseId);

  const listed = outcome.status === 'loaded' ? outcome.listed : [];
  const plan = planMove(uid, deps.storage, current.files, current.deepReports, listed);
  for (const { job } of plan) {
    if (job.attach && canAttachOriginal(job.attach)) deps.attach(job.attach);
    if (job.basic) deps.sync({ mode: 'basic', ...job.basic });
    if (job.deep) deps.sync({ mode: 'deep', ...job.deep });
  }
  markMoved(deps.storage, uid, plan.map(p => p.fileId));
  return { status: 'done', added: documents.length, moving: plan.length, unreadable: outcome.status === 'loaded' ? outcome.unreadable : 0 };
}

/**
 * Hook for the analyzer. `getCurrent` is read when the sync starts, so it sees the cabinet as loaded from this
 * browser; `onLoaded` adds the account's documents to it.
 */
export function useAccountCabinet(
  getCurrent: () => { files: CabinetFile[]; deepReports: Record<string, unknown> },
  onLoaded: (documents: LoadedDocument[], caseId: string) => void,
  deps: AccountCabinetDeps = defaultDeps(),
): AccountCabinetState {
  const [state, setState] = useState<AccountCabinetState>({ status: 'idle', added: 0, moving: 0, unreadable: 0 });
  const ran = useRef<string | null>(null);
  const latest = useRef({ getCurrent, onLoaded, deps });
  latest.current = { getCurrent, onLoaded, deps };

  useEffect(() => {
    const uid = latest.current.deps.uid();
    if (!uid || ran.current === uid) return;
    ran.current = uid;
    let live = true;
    setState(s => ({ ...s, status: 'loading' }));
    runAccountCabinetSync(latest.current.deps, latest.current.getCurrent(), (docs, caseId) => { if (live) latest.current.onLoaded(docs, caseId); })
      .then(result => { if (live) setState(result); })
      .catch(() => { if (live) setState({ status: 'failed', added: 0, moving: 0, unreadable: 0 }); });
    return () => { live = false; ran.current = null; };
  }, []);

  return state;
}
