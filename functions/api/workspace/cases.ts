import { handleCreateCase, type CaseEnv } from '../_parent-cases';

/** POST /api/workspace/cases — create a named case. The server chooses the filing client and owner. */
export const onRequestPost = ({ request, env }: { request: Request; env: CaseEnv }) => handleCreateCase(request, env);
