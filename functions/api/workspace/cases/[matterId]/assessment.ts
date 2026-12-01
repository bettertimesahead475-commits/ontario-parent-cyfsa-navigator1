import { handleGetCaseAssessment, handleRequestCaseAssessment, type AssessmentEnv } from '../../../_case-assessment';

/** POST /api/workspace/cases/:matterId/assessment — explicit, paid, owner-only, Pro entitlement required. */
export const onRequestPost = ({ request, env, params }: { request: Request; env: AssessmentEnv; params: { matterId: string } }) =>
  handleRequestCaseAssessment(request, env, String(params.matterId));

/** GET /api/workspace/cases/:matterId/assessment — the latest completed assessment, owner only. */
export const onRequestGet = ({ request, env, params }: { request: Request; env: AssessmentEnv; params: { matterId: string } }) =>
  handleGetCaseAssessment(request, env, String(params.matterId));
