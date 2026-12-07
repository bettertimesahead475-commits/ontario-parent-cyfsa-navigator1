import { WorkerEntrypoint } from 'cloudflare:workers';
import { executeStagingJob } from './staging-job-service';
import { checkStagingProvider } from './staging-provider-service';
import { runAnalyzerStorageRetention } from './analyzer-storage-retention';
// Only an explicitly bound Worker can call this named RPC entrypoint. HTTP cannot.
export class StagingAnalyzerJobs extends WorkerEntrypoint {
  async checkProvider(token, mode) { return checkStagingProvider(this.env, token, mode); }
  async processJob(body, attempts, channel) { return executeStagingJob(this.env, body, attempts, channel); }
}
// No public inference endpoint, job creation endpoint, credential reader, or queue handler.
export default {
  fetch() { return new Response('Not found', { status: 404 }); },
  async scheduled(_controller, env) {
    try {
      const outcome = await runAnalyzerStorageRetention(env);
      if (outcome.mode !== 'off') console.info('[ANALYZER_STORAGE_RETENTION]', JSON.stringify(outcome));
    } catch {
      // Never expose keys, user IDs, file names, object names or upstream response text.
      console.error('[ANALYZER_STORAGE_RETENTION_FAILED]');
      throw new Error('Analyzer storage cleanup could not be verified');
    }
  },
};
