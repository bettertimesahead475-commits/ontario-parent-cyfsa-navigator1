import { handleListAnalysisReports, handleSaveAnalysisReport } from '../../../_case-analysis-reports';
import type { CaseEnv } from '../../../_parent-cases';

/** POST /api/workspace/cases/:matterId/analysis-reports — save one full report for a document, create-once. No model or credit call. */
export const onRequestPost = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string } }) =>
  handleSaveAnalysisReport(request, env, String(params.matterId));

/** GET /api/workspace/cases/:matterId/analysis-reports?documentId=doc-… — list this account's saved reports for a document. */
export const onRequestGet = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string } }) =>
  handleListAnalysisReports(request, env, String(params.matterId));
