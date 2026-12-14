// Integration of batched Forensic checkpoint reads (PR 224) with lease-loss cancellation (PR 293).
// The real queue Worker (processJob), the real analyze handler and section pipeline, the real batched checkpoint
// loader and an in-memory checkpoint store with delayed reads, under fake timers. Synthetic text, mocked inference,
// no network, database, binding or billable call. Paid reservation, so free-trial accounting is not involved.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckpointRecord, CheckpointStore } from '../../functions/api/_job-checkpoints';

const H = vi.hoisted(() => ({
  leaseHeld: true,
  token: '',
  attempt: 0,
  writes: [] as { t: number; status: string; stage?: string; owned: boolean }[],
  saved: null as any,
  calls: [] as { stage: string; start: number; aborted: boolean; ok: boolean }[],
  durations: {} as Record<string, number>,
  failStage: '' as string,
  finalize: 0,
  release: 0,
}));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

vi.mock('../../functions/api/_durable-analysis-jobs', async (orig) => {
  const actual: any = await orig();
  const row = () => ({ job_id: 'job_ckpt_lease01', owner_uid: 'synthetic-owner', mode: 'full', input_key: 'inputs/x.json', session_id: 'synthetic-session', reservation_id: 'res_1', owner_bypass: false, attempt_count: H.attempt });
  return {
    ...actual,
    claimDurableJob: vi.fn(async (_env: unknown, _id: string, token: string) => { H.token = token; H.attempt += 1; H.leaseHeld = true; return { ...row(), status: 'running', worker_token: token }; }),
    readDurableJob: vi.fn(async () => ({ ...row(), status: 'running', worker_token: H.leaseHeld ? H.token : 'other-worker' })),
    loadDurableInput: vi.fn(async () => ({ documentText: DOC, fileName: 'synthetic.txt' })),
    loadPersistedReport: vi.fn(async () => H.saved),
    updateDurableJob: vi.fn(async (_env: unknown, input: any) => {
      await sleep(50);
      H.writes.push({ t: Date.now(), status: input.status, stage: input.stage, owned: H.leaseHeld });
      return H.leaseHeld;
    }),
  };
});
vi.mock('../../functions/api/_staging-credit-rpc', () => ({ createStagingCreditRpc: vi.fn() }));
vi.mock('../../functions/api/_free-credit-lifecycle', () => ({ finalizeFreeScan: vi.fn(), releaseFreeScan: vi.fn() }));
vi.mock('../../functions/api/_paid-credit-lifecycle', () => ({
  finalizePaidReservation: vi.fn(async () => { H.finalize += 1; return { status: 'consumed' }; }),
  releasePaidReservation: vi.fn(async () => { H.release += 1; return { status: 'released' }; }),
}));
vi.mock('../../functions/api/analyze', async (orig) => {
  const actual: any = await orig();
  const fetcher = async (url: any, init?: RequestInit) => {
    await sleep(50);
    if (init?.method && init.method !== 'GET' && String(url).includes('/storage/')) {
      const body = JSON.parse(String(init.body));
      if (body.status === 'completed') H.saved = body.report;
    }
    return new Response('{}', { status: 200 });
  };
  const generate = async (o: any) => {
    const call = { stage: o.stage as string, start: Date.now(), aborted: false, ok: false };
    H.calls.push(call);
    const signal: AbortSignal | undefined = o.signal;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, H.durations[o.stage] ?? 1_000);
      signal?.addEventListener('abort', () => { clearTimeout(timer); call.aborted = true; reject(signal.reason); }, { once: true });
    });
    if (H.failStage === o.stage) throw Object.assign(new Error('synthetic provider rejection'), { status: 400, retryable: false });
    call.ok = true;
    const text = o.stage === 'forensic_verification' ? JSON.stringify(verifierReply(o)) : JSON.stringify(SECTIONS[o.stage]);
    return { text, model: 'synthetic-opus', durationMs: 1, stopReason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
  };
  return { ...actual, handleAnalyzeRequest: (req: Request, env: any, deps: any) => actual.handleAnalyzeRequest(req, env, { ...deps, generate, fetcher, rpc: vi.fn() }) };
});

import { LEASE_HEARTBEAT_MS, processJob } from '../../workers/analyzer-queue-consumer';

const DOC = `SUPERIOR COURT OF JUSTICE (FAMILY COURT)
AFFIDAVIT OF INVESTIGATING WORKER
1. On October 12, 2026, the Society initiated an intake investigation under CYFSA s. 81.
2. The Society previously stated in writing: "we did not inform the court of the kinship option within the statutory window."`;
const SECTIONS: Record<string, unknown> = {
  'section:overview': { documentTitle: 'Child Protection Application', fileSummary: 'This synthetic document is a Child Protection Application alleging a lack of supervision on October 12, 2026.', completenessScore: 80, evidenceStrengthIndex: { score: 60, components: {} } },
  'section:redFlags': { redFlags: [{ id: 'rf1', severity: 'Worth Raising With Counsel', category: 'Hearsay', evidenceClassification: 'HEARSAY', phraseDetected: 'we did not inform the court of the kinship option', explanation: 'Kinship option was not raised.', verifyRequirement: 'Request disclosure.', legalReference: 'CYFSA s. 101', locationInDocument: 'Paragraph 2' }] },
  'section:chronology': { chronology: [{ date: 'October 12, 2026', event: 'Society initiated an intake investigation under CYFSA s. 81.', locationInDocument: 'Paragraph 1', evidenceClassification: 'DOCUMENTARY' }], contradictions: [] },
  'section:guidance': { whatToVerify: ['Verify intake records.'], whatToAskALawyer: ['Question: Can kinship be raised?'], whatIsMissing: ['Supervision logs.'], lawyerCaseBrief: ['ISSUE: Kinship alternatives under CYFSA s. 101.'] },
  'section:thresholds': { thresholdAnalysis: [{ thresholdChecked: 'Physical Harm Risk', isMet: 'Not Met', reasoning: 'No physical harm.' }] },
  'section:timeline': { proceduralTimelineViolations: [{ timelineRule: '30-Day Adjournment Limit', documentAssertion: 'Within limits.', evaluation: 'Compliant.' }], charterAndHumanRightsIssues: ['Section 7.'] },
};
const verifierReply = (o: any) => ({
  findings: [{ id: 'rf1', verdict: 'SUPPORTED', note: 'Supported.' }],
  thresholds: [...JSON.stringify(o.messages).matchAll(/\\"thresholdChecked\\": \\"([^\\]+)\\"/g)].map((m) => ({ thresholdChecked: m[1], verdict: 'SUPPORTED' })),
  overallAssessment: 'Consistent.',
});
const SECTION_KEYS = ['overview', 'redFlags', 'chronology', 'guidance', 'thresholds', 'timeline'];
const BASE_ENV = { ANALYZER_ENABLED: 'true', ANALYZER_JOB_CHECKPOINTS: 'on', FIREBASE_PROJECT_ID: 'synthetic-project', STAGING_SUPABASE_URL: 'https://synthetic.supabase.co', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service', ANTHROPIC_API_KEY: 'synthetic-anthropic' };

type ReadPlan = { delayMs?: number; fail?: Error; hang?: boolean };
function store(plan: Record<string, ReadPlan> = {}) {
  const records = new Map<string, CheckpointRecord>();
  const reads: { stage: string; start: number; end: number }[] = [];
  const saves: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const s: CheckpointStore = {
    async save(_jobId, stage, record) { saves.push(stage); if (records.has(stage)) return 'exists'; records.set(stage, record); return 'created'; },
    async load(_jobId, stage) {
      const p = plan[stage] ?? {};
      const read = { stage, start: Date.now(), end: -1 };
      reads.push(read);
      peak = Math.max(peak, ++inFlight);
      try {
        if (p.hang) await new Promise(() => undefined);
        await sleep(p.delayMs ?? 200);
        if (p.fail) throw p.fail;
        return records.get(stage) ?? null;
      } finally { inFlight -= 1; read.end = Date.now(); }
    },
  };
  return { s, records, reads, saves, peak: () => peak, inFlight: () => inFlight, plan };
}

async function deliver(env: Record<string, unknown>, o: { attempts?: number; during?: () => void; runMs?: number } = {}) {
  const msg = { body: { version: 1, jobId: 'job_ckpt_lease01' }, attempts: o.attempts ?? 1, ack: vi.fn(), retry: vi.fn() };
  const callsBefore = H.calls.length;
  const writesBefore = H.writes.length;
  const p = processJob(msg as any, env as any);
  o.during?.();
  await vi.advanceTimersByTimeAsync(o.runMs ?? 16 * 60_000);
  await p;
  return { msg, calls: H.calls.slice(callsBefore), writes: H.writes.slice(writesBefore) };
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network'); }));
  vi.useFakeTimers({ now: 0 });
  Object.assign(H, { leaseHeld: true, token: '', attempt: 0, writes: [], saved: null, calls: [], durations: {}, failStage: '', finalize: 0, release: 0 });
  return () => { vi.useRealTimers(); vi.unstubAllGlobals(); };
});

const sectionCalls = (calls: { stage: string }[]) => calls.filter((c) => c.stage.startsWith('section:')).map((c) => c.stage.slice(8)).sort();

describe('batched checkpoint reads with lease-loss cancellation (Forensic queued job)', () => {
  it('normal completion: six reads in two batches of three in stage order, report saved, credit finalized once', async () => {
    const st = store();
    const r = await deliver({ ...BASE_ENV, checkpointStore: st.s });
    expect(r.msg.ack).toHaveBeenCalledOnce();
    expect(r.msg.retry).not.toHaveBeenCalled();
    expect(st.reads.map((x) => x.stage).sort()).toEqual([...SECTION_KEYS].sort());
    expect(st.peak()).toBe(3);
    const firstBatchEnd = Math.max(...st.reads.slice(0, 3).map((x) => x.end));
    expect(st.reads.slice(3).every((x) => x.start >= firstBatchEnd)).toBe(true);
    expect(sectionCalls(r.calls)).toEqual([...SECTION_KEYS].sort());
    expect(r.calls.every((c) => c.ok && !c.aborted)).toBe(true);
    expect(Math.min(...r.calls.map((c) => c.start))).toBeGreaterThanOrEqual(Math.max(...st.reads.map((x) => x.end)));
    expect(st.saves.sort()).toEqual([...SECTION_KEYS].sort());
    expect(H.saved?.forensicVerification).toMatchObject({ status: 'completed' });
    expect(r.writes.some((w) => w.status === 'completed')).toBe(true);
    expect([H.finalize, H.release]).toEqual([1, 0]);
  });

  it('lease lost while three checkpoint reads are in flight: no provider call, checkpoint save, report save or credit change; redelivered', async () => {
    const st = store(Object.fromEntries(SECTION_KEYS.map((k) => [k, { delayMs: LEASE_HEARTBEAT_MS + 5_000 }])));
    const r = await deliver({ ...BASE_ENV, checkpointStore: st.s }, {
      during: () => { setTimeout(() => { H.leaseHeld = false; }, 1_000); },
    });
    expect(st.reads.length).toBeGreaterThanOrEqual(3);
    expect(st.peak()).toBeLessThanOrEqual(3);
    expect(st.inFlight()).toBe(0);
    expect(r.calls).toEqual([]);
    expect(st.saves).toEqual([]);
    expect(H.saved).toBeNull();
    expect(r.writes.some((w) => w.status === 'completed' || w.status === 'failed')).toBe(false);
    expect(r.msg.retry).toHaveBeenCalledOnce();
    expect(r.msg.ack).not.toHaveBeenCalled();
    expect([H.finalize, H.release]).toEqual([0, 0]);
  });

  it('lease lost during generation after batched reads: pending calls aborted, the new owner resumes from saved checkpoints and is charged once', async () => {
    const st = store();
    H.durations = { 'section:redFlags': 200_000, 'section:chronology': 200_000, 'section:overview': 200_000 };
    const a = await deliver({ ...BASE_ENV, checkpointStore: st.s }, {
      during: () => { setTimeout(() => { H.leaseHeld = false; }, 30_000); },
    });
    expect(a.msg.retry).toHaveBeenCalledOnce();
    expect(a.msg.ack).not.toHaveBeenCalled();
    expect(a.calls.filter((c) => c.aborted).length).toBeGreaterThan(0);
    expect(a.calls.filter((c) => c.start > 30_000 + LEASE_HEARTBEAT_MS + 1_000)).toEqual([]);
    expect(H.saved).toBeNull();
    expect([H.finalize, H.release]).toEqual([0, 0]);
    const savedByA = [...st.records.keys()];
    expect(savedByA.length).toBeGreaterThan(0);
    expect(savedByA).not.toContain('redFlags');

    H.durations = {};
    const b = await deliver({ ...BASE_ENV, checkpointStore: st.s }, { attempts: 2 });
    expect(b.msg.ack).toHaveBeenCalledOnce();
    expect(sectionCalls(b.calls)).toEqual(SECTION_KEYS.filter((k) => !savedByA.includes(k)).sort());
    expect(b.calls.every((c) => !c.aborted)).toBe(true);
    expect(H.saved?.forensicVerification).toMatchObject({ status: 'completed' });
    expect([H.finalize, H.release]).toEqual([1, 0]);
  });

  it('retry after a section failure resumes from checkpoints: only failed sections are re-run, report matches a clean run, charged once', async () => {
    const clean = store();
    await deliver({ ...BASE_ENV, checkpointStore: clean.s });
    const cleanReport = JSON.parse(JSON.stringify(H.saved));
    Object.assign(H, { saved: null, calls: [], finalize: 0, release: 0, attempt: 0 });

    const st = store();
    H.failStage = 'section:overview';
    const first = await deliver({ ...BASE_ENV, checkpointStore: st.s });
    expect(first.msg.ack).not.toHaveBeenCalled();
    const completedFirst = [...st.records.keys()].sort();
    expect(completedFirst).not.toContain('overview');
    expect(H.saved).toBeNull();
    expect(H.finalize).toBe(0);
    const firstReleases = H.release;

    H.failStage = '';
    const second = await deliver({ ...BASE_ENV, checkpointStore: st.s }, { attempts: 2 });
    expect(second.msg.ack).toHaveBeenCalledOnce();
    expect(sectionCalls(second.calls)).toEqual(SECTION_KEYS.filter((k) => !completedFirst.includes(k)).sort());
    const strip = (x: any) => JSON.parse(JSON.stringify(x, (k, v) => (/(At|Id|_at|_id|Ms|durationMs|timestamp|generatedAt)$/.test(k) ? undefined : v)));
    // Same fields as a clean run. Resumed sections are merged first, so key order differs (pre-existing, unchanged here).
    expect(Object.keys(H.saved).sort()).toEqual(Object.keys(cleanReport).sort());
    for (const k of ['redFlags', 'chronology', 'thresholdAnalysis', 'proceduralTimelineViolations', 'whatToVerify', 'fileSummary']) {
      expect(strip(H.saved[k])).toEqual(strip(cleanReport[k]));
    }
    expect(H.finalize).toBe(1);
    expect(H.release).toBe(firstReleases);
  });

  it('a retryable checkpoint read failure in the second batch stops before any provider call and is redelivered without a credit change', async () => {
    const fail = Object.assign(new Error('Job object could not be loaded.'), { name: 'DurableJobStorageError', retryable: true, status: 503 });
    const st = store({ guidance: { delayMs: 10, fail } });
    const r = await deliver({ ...BASE_ENV, checkpointStore: st.s });
    expect(st.reads).toHaveLength(6);
    expect(st.peak()).toBe(3);
    expect(st.inFlight()).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.msg.retry).toHaveBeenCalledOnce();
    expect(r.msg.ack).not.toHaveBeenCalled();
    expect([H.finalize, H.release]).toEqual([0, 0]);
  });

  it('a checkpoint read that never settles hits the hard deadline: no provider call, nothing saved, redelivered, no credit change', async () => {
    const st = store({ chronology: { hang: true } });
    const r = await deliver({ ...BASE_ENV, checkpointStore: st.s });
    expect(st.reads).toHaveLength(3);
    expect(r.calls).toEqual([]);
    expect(st.saves).toEqual([]);
    expect(H.saved).toBeNull();
    expect(r.msg.retry).toHaveBeenCalledOnce();
    expect(r.msg.ack).not.toHaveBeenCalled();
    expect([H.finalize, H.release]).toEqual([0, 0]);
  });
});
