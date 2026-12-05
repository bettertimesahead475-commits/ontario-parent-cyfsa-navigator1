/**
 * Benchmarks for the legal engine and assistant helpers. Runs only with BENCH=1, so normal test runs stay fast.
 * Prints median and p95 per operation. Numbers are for this machine and runner only.
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import golden from '../../shared/legal-intelligence/fixtures/retrieval.golden.json';
import reasoningFixture from '../../shared/legal-intelligence/fixtures/reasoning.golden.json';
import type { SectionRow } from '../../shared/legal-intelligence/retrieval';
import { searchSections, checkCitations } from '../../shared/legal-intelligence/retrieval';
import { analyze, type ChatRequest } from '../../shared/legal-intelligence/engine';
import { redactEmailAddresses, sanitizeUntrustedText } from '../../shared/legal-intelligence/evidence';
import { detectContradictions, flattenAssessment } from '../../shared/legal-intelligence/case-analysis';
import type { CaseFinding } from '../../shared/legal-intelligence/chat-service';

const fixture = golden as unknown as { rows: SectionRow[]; authority_citations: string[]; search: Array<{ query: string; as_of_date: string | null; top_k: number }> };

function time(label: string, runs: number, fn: () => void, results: string[]) {
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    fn();
    samples.push(performance.now() - t);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(runs / 2)];
  const p95 = samples[Math.min(runs - 1, Math.floor(runs * 0.95))];
  results.push(`${label.padEnd(38)} runs=${String(runs).padStart(4)}  median=${median.toFixed(3)}ms  p95=${p95.toFixed(3)}ms`);
}

describe.skipIf(process.env.BENCH !== '1')('benchmarks', () => {
  it('measures the legal engine and assistant helpers', () => {
    const results: string[] = [];
    const queries = fixture.search.map((c) => c);
    time('searchSections (golden corpus, 20 rows)', 500, () => {
      for (const q of queries.slice(0, 20)) searchSections(fixture.rows, q.query, q.as_of_date, q.top_k);
    }, results);

    const reasoningData = reasoningFixture as unknown as { rows: SectionRow[]; authority_citations: string[]; today: string; cases: Array<{ request: ChatRequest }> };
    const reasoningCases = reasoningData.cases.slice(0, 10).map((c) => c.request);
    time('analyze (10 golden reasoning cases)', 100, () => {
      for (const r of reasoningCases) analyze(r, { rows: reasoningData.rows, authorityCitations: reasoningData.authority_citations, today: reasoningData.today });
    }, results);

    const longDoc = 'The worker said the notice was late. '.repeat(20_000);
    time('sanitizeUntrustedText (~740 KB)', 10, () => sanitizeUntrustedText(longDoc), results);
    time('redactEmailAddresses (2 MB, no @)', 10, () => redactEmailAddresses('a.'.repeat(1_000_000)), results);
    time('checkCitations (~740 KB text)', 10, () => checkCitations(longDoc, fixture.rows, fixture.authority_citations), results);

    const findings: CaseFinding[] = Array.from({ length: 200 }, (_, i) => ({
      id: `f${i}`, summary: `s${i}`, label: 'ORIGINAL_EVIDENCE', analysisMode: 'basic', documentId: `d${i % 20}`, pageNumber: 1,
      quote: null, eventDate: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, origin: 'analysis_item',
    }));
    time('detectContradictions (200 findings)', 50, () => detectContradictions(findings), results);
    const sections = { allegations: Array.from({ length: 300 }, (_, i) => ({ text: `p${i}`, basis: 'allegation', sources: ['d'] })) };
    time('flattenAssessment (300 points)', 50, () => flattenAssessment(sections), results);

    const out = results.join('\n') + '\n';
    if (process.env.BENCH_OUT) fs.writeFileSync(process.env.BENCH_OUT, out);
    expect(out).toContain('searchSections');
  });
});
