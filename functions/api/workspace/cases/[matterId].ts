import { handleRenameCase, type CaseEnv } from '../../_parent-cases';

/** PATCH /api/workspace/cases/:matterId — rename a case the signed-in account owns. */
export const onRequestPatch = ({ request, env, params }: { request: Request; env: CaseEnv; params: { matterId: string } }) =>
  handleRenameCase(request, env, String(params.matterId));
