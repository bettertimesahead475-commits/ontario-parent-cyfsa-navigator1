import { handleSetParentNote } from '../../../../_case-items';
import type { CaseEnv } from '../../../../_parent-cases';

/** PATCH /api/workspace/cases/:matterId/items/:itemId — the parent's own note. Analysis fields are never changed. */
export const onRequestPatch = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string; itemId: string } }) =>
  handleSetParentNote(request, env, String(params.matterId), String(params.itemId));
