// Pages Function entry point: POST /api/isolated-staging/jobs (issue #248). Disabled unless ISOLATED_STAGING_JOBS_ENABLED is 'true'.
import { handleIsolatedStagingCreate, type IsolatedCreateEnv } from '../_isolated-staging-jobs';

export const onRequestPost = async (context: { request: Request; env: IsolatedCreateEnv }): Promise<Response> =>
  handleIsolatedStagingCreate(context.request, context.env);
