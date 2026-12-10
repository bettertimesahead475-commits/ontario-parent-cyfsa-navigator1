import type { AnalysisWorkspaceTarget } from './localWorkspace';
import { documentKeyFor, looksLikeRawFile } from './syncClient';

export interface AnalysisRecoveryTarget extends AnalysisWorkspaceTarget {
  jobId: string;
  fileId: string;
  mode: 'basic' | 'deep';
  documentId?: string;
  localDocumentId?: string;
}

const keyFor = (owner: string, jobId: string) => `OPA_ANALYZER_WORKSPACE_TARGET_${owner}:${jobId}`;

export function verifiedDocumentKey(text: string): string | undefined {
  return text.trim() && !looksLikeRawFile(text) ? documentKeyFor(text) : undefined;
}

export function saveAnalysisRecoveryTarget(target: AnalysisRecoveryTarget): void {
  try { localStorage.setItem(keyFor(target.owner, target.jobId), JSON.stringify(target)); } catch { /* browser may block storage */ }
}

export function readAnalysisRecoveryTarget(owner: string, jobId: string): AnalysisRecoveryTarget | null {
  try {
    const target = JSON.parse(localStorage.getItem(keyFor(owner, jobId)) || 'null');
    return target?.owner === owner && target.jobId === jobId && typeof target.fileId === 'string'
      && (target.mode === 'basic' || target.mode === 'deep')
      && (target.caseId === null || typeof target.caseId === 'string')
      ? target : null;
  } catch { return null; }
}

export function forgetAnalysisRecoveryTarget(owner: string, jobId: string): void {
  if (!readAnalysisRecoveryTarget(owner, jobId)) return;
  try { localStorage.removeItem(keyFor(owner, jobId)); } catch { /* browser may block storage */ }
}
