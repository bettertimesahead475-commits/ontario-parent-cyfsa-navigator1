import { handleCaseActionWorkspace, isCaseActionsPath } from '../_case-actions-handler';
import { handleMatterAccess, type MatterAccessEnv } from '../_matter-access-handler';
import type { CaseEnv } from '../_parent-cases';

/**
 * Catch-all for /api/matters/:matterId/* routes on Cloudflare Pages Functions.
 * Dispatches /case-actions/* to the native Case-Action Workspace handler and
 * preserves existing matter access-grant routing for all other paths.
 */
export const onRequest = (context: { request: Request; env: MatterAccessEnv & CaseEnv }) => {
  const pathname = new URL(context.request.url).pathname;
  if (isCaseActionsPath(pathname)) {
    return handleCaseActionWorkspace(context.request, context.env);
  }
  return handleMatterAccess(context.request, context.env);
};
