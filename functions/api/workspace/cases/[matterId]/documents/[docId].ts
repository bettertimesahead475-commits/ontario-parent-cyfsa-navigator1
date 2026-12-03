import { handleDeleteDocument } from '../../../../_case-documents';
import type { CaseEnv } from '../../../../_parent-cases';

/** DELETE /api/workspace/cases/:matterId/documents/:docId — removes the stored bytes, then marks the record deleted. */
export const onRequestDelete = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string; docId: string } }) =>
  handleDeleteDocument(request, env, String(params.matterId), String(params.docId));
