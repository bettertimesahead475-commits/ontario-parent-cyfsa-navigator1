import { handleMatterAccess, type MatterAccessEnv } from '../_matter-access-handler';

/** Catch-all for the matter access grant paths that the existing frontend calls. Routing is in the shared handler. */
export const onRequest = (context: { request: Request; env: MatterAccessEnv }) => handleMatterAccess(context.request, context.env);
