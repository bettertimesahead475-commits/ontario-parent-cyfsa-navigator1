import { handleCreateCase, handleListCases, type CaseEnv } from '../_parent-cases';

/** POST /api/workspace/cases — create a named case. The server chooses the filing client and owner. */
export const onRequestPost = ({ request, env }: { request: Request; env: CaseEnv }) => handleCreateCase(request, env);

/** GET /api/workspace/cases — the signed-in owner's own cases (OWNER membership only). */
export const onRequestGet = ({ request, env }: { request: Request; env: CaseEnv }) => handleListCases(request, env);
