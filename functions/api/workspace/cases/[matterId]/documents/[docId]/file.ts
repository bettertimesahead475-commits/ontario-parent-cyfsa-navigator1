import { handleDocumentFile } from '../../../../../_case-documents';
import type { CaseEnv } from '../../../../../_parent-cases';

/** GET /api/workspace/cases/:matterId/documents/:docId/file — the owner's own original, as an attachment. */
export const onRequestGet = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string; docId: string } }) =>
  handleDocumentFile(request, env, String(params.matterId), String(params.docId));
