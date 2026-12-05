/**
 * Offline contract check: a reanalysis result must be readable by the parent report pipeline.
 *
 * The input is the SYNTHETIC analyzer fixture in eval/parent-report-fixture (hand-written, not model output; its own
 * note says so). No provider is called. This proves the pipeline accepts the report shape the analyzer prompt asks
 * for. It does NOT prove that a live model returns that shape. That needs a recorded live response, which needs the
 * approved live run.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { applyReportGuards, mergeVerification } from '../../api/services/analyzerSections';
import { stripJsonCodeFence } from '../../shared/linearText';
import { buildParentReportView } from '../../src/utils/parentReportView';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`../../eval/parent-report-fixture/${name}`, import.meta.url)), 'utf8');
const affidavit = fixture('synthetic-affidavit.md');

/** The same parse the reanalysis handler applies to model output. */
function parseAsHandler(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stripJsonCodeFence(text));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('REPORT_NOT_OBJECT');
  return parsed as Record<string, unknown>;
}

describe('reanalysis output is readable by the parent report pipeline (synthetic fixture)', () => {
  it('accepts the analyzer report shape through the handler parse, guards, second review and parent view', () => {
    const report = parseAsHandler(fixture('raw-analysis.json'));
    const guarded = applyReportGuards(report, affidavit);
    mergeVerification(guarded, JSON.parse(fixture('second-review.json')), 'opus');
    const view = buildParentReportView(guarded as never) as unknown as { findings: Array<{ id: string }> };
    // The fixture has red flags rf1 to rf7. The defective rf6 must not reach the parent view. The rest must.
    const ids = view.findings.map((f) => f.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids).not.toContain('rf6');
    expect(ids).toEqual(expect.arrayContaining(['rf1', 'rf2', 'rf3']));
  });

  it('accepts the same report when a model wraps it in a json code fence', () => {
    const fenced = '```json\n' + fixture('raw-analysis.json') + '\n```';
    expect(() => applyReportGuards(parseAsHandler(fenced), affidavit)).not.toThrow();
  });

  it('rejects text that is not a JSON object before it reaches the viewer', () => {
    expect(() => parseAsHandler('Here is my analysis: none')).toThrow();
    expect(() => parseAsHandler('[{"documentTitle":"x"}]')).toThrow('REPORT_NOT_OBJECT');
  });
});
