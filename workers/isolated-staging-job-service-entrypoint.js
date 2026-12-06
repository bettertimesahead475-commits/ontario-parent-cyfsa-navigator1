import { WorkerEntrypoint } from 'cloudflare:workers';
import { processIsolatedDelivery } from './isolated-staging-analyzer-adapter';

// Issue #248: the isolated executor. Disabled by default: with ANALYZER_ENABLED not 'true', or with an unconfigured or
// live database origin, the adapter throws before any claim, credit change or network call. Model calls are
// fail-closed unless an injected generate function is supplied. Plain JavaScript, like the staging entrypoint, so the
// project type-check does not load cloudflare:workers.
export class IsolatedStagingAnalyzerJobs extends WorkerEntrypoint {
  async processJob(body, attempts, channel) {
    return processIsolatedDelivery(body, attempts, channel, this.env);
  }
}

// No public endpoint of any kind.
export default { fetch() { return new Response('Not found', { status: 404 }); } };
