import { parseAnalyzerQueueMessage } from '../functions/api/_analyzer-queue-contract';
import { ISOLATED_DEAD_LETTER_QUEUE, ISOLATED_JOBS_QUEUE } from '../shared/isolatedStagingAnalyzer';

// Issue #248: relay for the isolated queue pair only. It refuses every other queue name, including the live staging names.
export type IsolatedDisposition = { action: 'ack' } | { action: 'retry'; delaySeconds: number };

export interface IsolatedRelayEnv {
  ANALYZER_EXECUTOR?: { processJob(body: unknown, attempts: number, channel: 'primary' | 'dead-letter'): Promise<IsolatedDisposition> };
}

interface Delivery { body: unknown; attempts: number; ack(): void; retry(options?: { delaySeconds?: number }): void; }

export default {
  fetch(): Response { return new Response('Not found', { status: 404 }); },
  async queue(batch: { queue: string; messages: Delivery[] }, env: IsolatedRelayEnv) {
    if (batch.queue !== ISOLATED_JOBS_QUEUE && batch.queue !== ISOLATED_DEAD_LETTER_QUEUE) throw new Error('Unexpected isolated staging queue');
    if (!env.ANALYZER_EXECUTOR) throw new Error('Isolated analyzer service binding missing');
    for (const message of batch.messages) {
      let body;
      try { body = parseAnalyzerQueueMessage(message.body); } catch { message.ack(); continue; }
      try {
        const result = await env.ANALYZER_EXECUTOR.processJob(body, message.attempts, batch.queue === ISOLATED_JOBS_QUEUE ? 'primary' : 'dead-letter');
        if (result.action === 'ack') message.ack();
        else if (result.action === 'retry' && Number.isFinite(result.delaySeconds) && result.delaySeconds >= 0 && result.delaySeconds <= 900) {
          message.retry({ delaySeconds: result.delaySeconds });
        } else throw new Error('Invalid isolated analyzer disposition');
      } catch {
        console.error('[ISOLATED_STAGING_ANALYZER_RPC_RETRY]');
        message.retry({ delaySeconds: 30 });
      }
    }
  },
};
