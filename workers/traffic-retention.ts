import { TRAFFIC_RETENTION_DAYS } from '../shared/trafficAnalytics';
import type { TrafficDb } from '../functions/api/_traffic-runtime';

export async function pruneTraffic(db: TrafficDb, at: number): Promise<void> {
  const cutoff = new Date(at - TRAFFIC_RETENTION_DAYS * 86_400_000).toISOString();
  // Bounded work; the next scheduled run resumes if more than this many rows have expired.
  for (let i = 0; i < 8; i++) {
    const result = await db.prepare(`DELETE FROM public_traffic_views WHERE view_key IN
      (SELECT view_key FROM public_traffic_views WHERE captured_at < ? ORDER BY captured_at LIMIT 1000)`)
      .bind(cutoff).run() as { meta?: { changes?: number } };
    if ((result.meta?.changes ?? 0) < 1000) break;
  }
}

export default {
  scheduled(controller: { scheduledTime: number }, env: { TRAFFIC_DB: TrafficDb }, ctx: { waitUntil(promise: Promise<unknown>): void }) {
    ctx.waitUntil(pruneTraffic(env.TRAFFIC_DB, controller.scheduledTime));
  },
};
