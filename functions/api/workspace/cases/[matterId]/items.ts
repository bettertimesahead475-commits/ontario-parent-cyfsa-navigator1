import { handleCreateAssistantItem, handleListItems } from '../../../_case-items';
import type { CaseEnv } from '../../../_parent-cases';

/** GET /api/workspace/cases/:matterId/items — the case's analysed points, owner-scoped. */
export const onRequestGet = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string } }) =>
  handleListItems(request, env, String(params.matterId));

/** POST /api/workspace/cases/:matterId/items — one entry the parent chose to keep from the Case Assistant. Owner-scoped. */
export const onRequestPost = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string } }) =>
  handleCreateAssistantItem(request, env, String(params.matterId));
