import { handleListCases, type CaseEnv } from './_parent-cases';

/** GET /api/review-matters — the signed-in account's own cases, for the workspace case selector. */
export const onRequestGet = ({ request, env }: { request: Request; env: CaseEnv }) => handleListCases(request, env);
