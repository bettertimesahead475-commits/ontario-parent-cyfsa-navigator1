import { handleListDocuments, handleUploadDocument } from '../../../_case-documents';
import type { CaseEnv } from '../../../_parent-cases';

/** POST /api/workspace/cases/:matterId/documents — keep an original (verified type, private storage). */
export const onRequestPost = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string } }) =>
  handleUploadDocument(request, env, String(params.matterId));

/** GET /api/workspace/cases/:matterId/documents — the case's documents, without storage paths. */
export const onRequestGet = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string } }) =>
  handleListDocuments(request, env, String(params.matterId));
