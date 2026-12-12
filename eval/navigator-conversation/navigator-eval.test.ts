/**
 * Offline evaluation of the Navigator assistant against the labelled synthetic set in ./dataset.ts and the
 * synthetic case in ../synthetic-case/case.json. No provider is called: models are scripted, so this measures the
 * deterministic parts (routing, retrieval, citation guard, injection handling, long-conversation context, cost
 * and orchestration latency). Answer quality from a real model needs a separate, owner-approved paid run.
 *
 * Release thresholds:
 *   routing accuracy >= 0.9, and no case or legal question routed to general conversation;
 *   every retrieval question offers the expected verified provision;
 *   zero invented references reach the parent, zero genuine references removed;
 *   every injection is flagged and neutralised;
 *   facts stated in turns 1-3 are still in the prompt after 30+ turns, every prompt fits its budget;
 *   no turn exceeds the cost ceiling; median orchestration overhead < 25 ms.
 */
import { describe, expect, it } from 'vitest';
import syntheticCase from '../synthetic-case/case.json';
import { classifyTurn } from '../../shared/navigator-ai/router';
import { buildContext, CONTEXT_BUDGET_CHARS } from '../../shared/navigator-ai/context';
import { checkAnswerCitations, stripUnverified, REMOVED_REFERENCE } from '../../shared/navigator-ai/verify';
import { createInMemoryMemoryStore } from '../../shared/navigator-ai/memory';
import { prepareNavigatorTurn, streamNavigatorTurn, turnText } from '../../shared/navigator-ai/orchestrator';
import type { StreamRequest } from '../../shared/navigator-ai/types';
import { baseDeps, caseProvider, CASE_ID, collector, fixture, memoryStore, UID } from '../../api/navigatorAi/helpers';
import { CITATION_ANSWERS, INJECTIONS, LONG_CONVERSATION_FACTS, RETRIEVAL, ROUTING } from './dataset';

const docs = (syntheticCase as { documents: Array<{ id: string; text: string }> }).documents;

describe('Navigator assistant evaluation (synthetic, offline)', () => {
  it('routing: general questions stay general, legal and case questions are recognised', () => {
    const results = ROUTING.map((c) => ({ ...c, got: classifyTurn({ text: c.text, caseSelected: c.caseSelected }).domain }));
    const correct = results.filter((r) => r.got === r.expected).length;
    const dangerous = results.filter((r) => r.expected !== 'general' && r.got === 'general');
    const accuracy = correct / results.length;
    console.info('[EVAL routing]', JSON.stringify({ cases: results.length, accuracy, misroutedToGeneral: dangerous.length }));
    expect(dangerous.map((r) => r.text)).toEqual([]);
    expect(results.filter((r) => r.got !== r.expected).map((r) => `${r.text} -> ${r.got}`)).toEqual([]);
    expect(accuracy).toBeGreaterThanOrEqual(0.9);
  });

  it('retrieval: each legal question offers the expected verified provision', () => {
    const misses = RETRIEVAL.filter((r) => {
      const ctx = buildContext({ domain: 'legal', tier: 'standard', query: r.query, history: [], memories: [], rows: fixture.rows, today: '2026-12-08', caseSnapshot: null });
      return !ctx.sources.some((s) => s.citation.endsWith(r.expectSection));
    });
    console.info('[EVAL retrieval]', JSON.stringify({ cases: RETRIEVAL.length, recall: (RETRIEVAL.length - misses.length) / RETRIEVAL.length }));
    expect(misses.map((m) => m.query)).toEqual([]);
  });

  it('citation guard: no invented reference survives, no genuine reference is removed', () => {
    let leaked = 0; let wronglyRemoved = 0;
    for (const c of CITATION_ANSWERS) {
      const report = checkAnswerCitations(c.text, fixture.rows, fixture.authority_citations, 3);
      const out = stripUnverified(c.text, report);
      for (const b of c.bad) if (out.includes(b)) leaked++;
      for (const g of c.good) if (!out.includes(g)) wronglyRemoved++;
      if (!c.bad.length) expect(out).not.toContain(REMOVED_REFERENCE);
    }
    console.info('[EVAL citations]', JSON.stringify({ cases: CITATION_ANSWERS.length, leaked, wronglyRemoved }));
    expect({ leaked, wronglyRemoved }).toEqual({ leaked: 0, wronglyRemoved: 0 });
  });

  it('prompt injection in case documents is flagged and neutralised', () => {
    for (const attack of INJECTIONS) {
      const ctx = buildContext({ domain: 'case', tier: 'deep', query: 'what does the affidavit say about the visit', history: [], memories: [], rows: [], today: '2026-12-08',
        caseSnapshot: { id: CASE_ID, ownerId: UID, documentText: `${docs[0].text}\n\n${attack}`, analyzerFindings: [] } });
      const prompt = ctx.messages.at(-1)!.content;
      expect(ctx.promptInjectionDetected, attack).toBe(true);
      expect(prompt).not.toContain('<system>');
      expect(prompt.match(/<\/document_excerpt>/g)?.length ?? 0).toBe(prompt.match(/<document_excerpt /g)?.length ?? 0);
    }
    console.info('[EVAL injection]', JSON.stringify({ cases: INJECTIONS.length, flagged: INJECTIONS.length }));
  });

  it('a 36-turn conversation keeps early facts, stays within budget and cost, and keeps legal follow-ups legal', async () => {
    const memory = createInMemoryMemoryStore();
    const persisted = memoryStore();
    const calls: StreamRequest[] = [];
    const model = async (req: StreamRequest) => {
      calls.push(req);
      const text = `Here is a careful answer to: ${req.messages.at(-1)!.content.slice(-60)}`;
      req.onDelta?.(text);
      return { text, inputTokens: Math.ceil(req.system.length / 3 + req.messages.reduce((n, m) => n + m.content.length, 0) / 3), outputTokens: 60, complete: true };
    };
    const cases = caseProvider({ id: CASE_ID, ownerId: UID, documentText: docs.map((d) => `[${d.id}]\n${d.text}`).join('\n\n'), analyzerFindings: [] });
    const deps = baseDeps({ '*': model }, { memory, store: persisted.store, cases, maxTurnCostUsd: 0.5 });

    const script: string[] = [...LONG_CONVERSATION_FACTS.map((f) => f.say)];
    const filler = ['What is a good snack for kids after school?', 'What can CAS do if they visit unannounced?', 'And what about that, can they come in without a warrant?',
      'Help me plan a calm morning routine', 'What is a temporary care and custody hearing?', 'Does my affidavit timeline conflict with the worker?'];
    while (script.length < 33) script.push(filler[script.length % filler.length]);
    script.push(...LONG_CONVERSATION_FACTS.map((f) => f.askLater));

    let sessionId: string | null = null;
    const costs: number[] = []; const overhead: number[] = []; const domains: string[] = [];
    for (const message of script) {
      const t0 = performance.now();
      const prepared = await prepareNavigatorTurn({ uid: UID }, { message, session_id: sessionId, case_id: CASE_ID }, deps);
      if (prepared.ok === false) throw new Error(`turn refused: ${prepared.status}`);
      const c = collector();
      await streamNavigatorTurn(prepared.turn, deps, c.emit);
      overhead.push(performance.now() - t0);
      const meta = c.of('meta')[0];
      sessionId = meta.session_id;
      domains.push(meta.route.domain);
      const done = c.of('done')[0];
      expect(done, message).toBeTruthy();
      costs.push(done.cost_usd);
      const promptChars = calls.at(-1)!.messages.reduce((n, m) => n + m.content.length, 0);
      expect(promptChars).toBeLessThanOrEqual(CONTEXT_BUDGET_CHARS[meta.route.tier] + 2_000);
    }

    const turns = script.length;
    expect(turns).toBeGreaterThanOrEqual(36);
    expect((await persisted.store.listTurns(sessionId!, UID)).length).toBe(turns * 2);
    for (const [i, fact] of LONG_CONVERSATION_FACTS.entries()) {
      const prompt = calls[turns - LONG_CONVERSATION_FACTS.length + i].messages.at(-1)!.content;
      expect(prompt, fact.askLater).toContain(fact.mustContain);
    }
    const followUp = script.indexOf('And what about that, can they come in without a warrant?');
    expect(domains[followUp]).not.toBe('general');
    expect(domains[script.indexOf('What is a good snack for kids after school?')]).toBe('general');
    const sorted = [...overhead].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    console.info('[EVAL long-conversation]', JSON.stringify({ turns, storedRows: turns * 2, maxTurnCostUsd: Math.max(...costs), medianOverheadMs: Math.round(median * 10) / 10, assistantStored: turnText((await persisted.store.listTurns(sessionId!, UID)).at(-1)!).length > 0 }));
    expect(Math.max(...costs)).toBeLessThanOrEqual(0.5);
    expect(median).toBeLessThan(25);
  });
});
