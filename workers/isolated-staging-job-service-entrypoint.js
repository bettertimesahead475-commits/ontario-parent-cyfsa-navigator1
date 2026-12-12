import { WorkerEntrypoint } from 'cloudflare:workers';
import { processIsolatedDelivery } from './isolated-staging-analyzer-adapter';
import { createCloudflareGenerateFn } from '../functions/api/_analyzer-model-adapter';
import { createIsolatedNetworkGuard } from '../shared/isolatedStagingAnalyzer';

const qaDatabase = 'https://ebdnxzcvcyogjaiqydkt.supabase.co';
const qaFirebase = 'cyfsa-navigator-e2e-20261108';
const providerOrigin = 'https://api.anthropic.com';

export class IsolatedStagingAnalyzerJobs extends WorkerEntrypoint {
  async processJob(body, attempts, channel) {
    if (this.env.ISOLATED_STAGING_DATABASE_ORIGIN !== qaDatabase || this.env.FIREBASE_PROJECT_ID !== qaFirebase) {
      throw new Error('Isolated analyzer requires the approved QA database and Firebase project');
    }

    // Only the dedicated QA provider credential reaches the model adapter.
    // Database calls still use the separate origin guard in processIsolatedDelivery.
    const qaProviderKey = this.env.QA_ANTHROPIC_API_KEY;
    const generate = createCloudflareGenerateFn(
      { ANTHROPIC_API_KEY: qaProviderKey },
      createIsolatedNetworkGuard(providerOrigin),
    );
    return processIsolatedDelivery(
      body,
      attempts,
      channel,
      { ...this.env, ANTHROPIC_API_KEY: qaProviderKey },
      { generate },
    );
  }
}

// No public endpoint of any kind.
export default { fetch() { return new Response('Not found', { status: 404 }); } };
