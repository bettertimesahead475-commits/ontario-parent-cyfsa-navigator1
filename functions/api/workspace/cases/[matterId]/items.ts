import { handleListItems } from '../../../_case-items';
import type { CaseEnv } from '../../../_parent-cases';

/** GET /api/workspace/cases/:matterId/items — the case's analysed points, owner-scoped. */
export const onRequestGet = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string } }) =>
  handleListItems(request, env, String(params.matterId));
