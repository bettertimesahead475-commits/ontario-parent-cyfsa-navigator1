import { handleAnalysisSync } from '../../../_case-items';
import type { CaseEnv } from '../../../_parent-cases';

/** POST /api/workspace/cases/:matterId/analysis-sync — apply one completed analysis to a case. No model call. */
export const onRequestPost = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string } }) =>
  handleAnalysisSync(request, env, String(params.matterId));
