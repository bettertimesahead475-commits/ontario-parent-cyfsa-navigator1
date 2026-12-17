import { handleDocumentText } from '../../../../../_case-documents';
import type { CaseEnv } from '../../../../../_parent-cases';

/** GET /api/workspace/cases/:matterId/documents/:docId/text — the owner's extracted text for one document. */
export const onRequestGet = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string; docId: string } }) =>
  handleDocumentText(request, env, String(params.matterId), String(params.docId));
