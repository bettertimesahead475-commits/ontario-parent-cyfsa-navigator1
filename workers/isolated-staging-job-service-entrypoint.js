import { WorkerEntrypoint } from 'cloudflare:workers';
import { assertIsolatedStagingEnvironment } from '../shared/isolatedStagingAnalyzer';

// Issue #248: the isolated executor fails closed. It validates its environment on every call and
// refuses to run while the isolated database is unconfigured. Job processing is intentionally NOT wired here:
// it needs an isolated-database adapter that does not reuse the live staging executor (see the handoff notes).
// Plain JavaScript, like workers/staging-job-service-entrypoint.js, so the project type-check does not load cloudflare:workers.
export class IsolatedStagingAnalyzerJobs extends WorkerEntrypoint {
  async processJob(_body, _attempts, _channel) {
    assertIsolatedStagingEnvironment(this.env, 'executor');
    throw new Error('Isolated staging analyzer processing is not wired in this build');
  }
}

// No public endpoint of any kind.
export default { fetch() { return new Response('Not found', { status: 404 }); } };
