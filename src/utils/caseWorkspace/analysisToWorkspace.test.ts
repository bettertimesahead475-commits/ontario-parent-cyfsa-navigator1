import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dedupeWithinAnalysis, mapAnalysisToWorkspace, parseLocation, stableHash } from './analysisToWorkspace';

// Synthetic fixture only: invented names, dates and file numbers. No model output is produced here.
const fixture = resolve(__dirname, '..', '..', '..', 'eval', 'parent-report-fixture');
const affidavit = readFileSync(resolve(fixture, 'synthetic-affidavit.md'), 'utf8');
const raw = JSON.parse(readFileSync(resolve(fixture, 'raw-analysis.json'), 'utf8'));
const source = { documentId: 'doc-affidavit', text: affidavit };

describe('analyzer to workspace mapping (offline, no model call)', () => {
  it('stores a red flag only when its quotation appears verbatim, with its page and paragraph', () => {
    const { items, skipped } = mapAnalysisToWorkspace(raw, source, { id: 'run-1', mode: 'basic' });
    const procedural = items.find(i => i.kind === 'PROCEDURAL_CONCERN');
    expect(procedural).toBeDefined();
    expect(procedural!.quote).toBe('No warrant was produced to the Respondent.');
    expect(procedural!.verification).toBe('VERBATIM_IN_DOCUMENT');
    expect(procedural!.location).toMatchObject({ page: 3, paragraph: 6 });
    expect(procedural!.suggestedAction).toContain('lawyer');
    // The deliberately misquoted finding in the fixture is kept out of the workspace.
    expect(skipped.find(s => s.reason === 'red_flag_quote_not_in_document')?.count).toBeGreaterThanOrEqual(1);
    expect(items.every(i => i.verification !== 'VERBATIM_IN_DOCUMENT' || i.quote !== null)).toBe(true);
  });

  it('never calls a chronology summary or analyzer assertion verbatim', () => {
    const { items } = mapAnalysisToWorkspace(raw, source, { id: 'run-1', mode: 'basic' });
    for (const event of items.filter(i => i.kind === 'EVENT' && i.date !== null)) {
      if (event.title !== 'Hearing date' && event.title !== 'Date not stated') {
        expect(event.verification).toBe('ANALYZER_ASSERTION');
        expect(event.quote).toBeNull();
      }
    }
  });

  it('stores parties and file number only when the document says them verbatim', () => {
    const { items } = mapAnalysisToWorkspace(raw, source, { id: 'run-1', mode: 'basic' });
    expect(items.find(i => i.kind === 'COURT_FILE_NUMBER')?.description).toBe('FC-26-0000');
    expect(items.find(i => i.title === 'Applicant')?.description).toBe("Example Children's Aid Society");
    const fabricated = { ...raw, metadata: { ...raw.metadata, respondentName: 'Invented Person Not In Text' } };
    const result = mapAnalysisToWorkspace(fabricated, source, { id: 'run-2', mode: 'basic' });
    expect(result.items.find(i => i.title === 'Respondent')).toBeUndefined();
    expect(result.skipped.some(s => s.reason === 'Respondent_not_in_document')).toBe(true);
  });

  it('gives the same identity to the same point from Basic Review and from Deep Scan', () => {
    const basic = mapAnalysisToWorkspace(raw, source, { id: 'run-basic', mode: 'basic' }).items;
    const deep = mapAnalysisToWorkspace(raw, source, { id: 'run-deep', mode: 'deep' }).items;
    expect(basic.map(i => i.fingerprint)).toEqual(deep.map(i => i.fingerprint));
    expect(basic[0].analysisId).not.toBe(deep[0].analysisId);
  });

  it('detects changed wording of the same point, so the server can keep both as a conflict', () => {
    const reworded = JSON.parse(JSON.stringify(raw));
    reworded.redFlags[0].explanation = 'A different explanation of the same passage.';
    const a = mapAnalysisToWorkspace(raw, source, { id: 'a', mode: 'basic' }).items.find(i => i.kind === 'PROCEDURAL_CONCERN')!;
    const b = mapAnalysisToWorkspace(reworded, source, { id: 'b', mode: 'deep' }).items.find(i => i.kind === 'PROCEDURAL_CONCERN')!;
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.contentHash).not.toBe(b.contentHash);
  });

  it('collapses repeats inside one analysis', () => {
    const doubled = JSON.parse(JSON.stringify(raw));
    doubled.redFlags.push(doubled.redFlags[0]);
    const { items } = mapAnalysisToWorkspace(doubled, source, { id: 'x', mode: 'basic' });
    const procedural = items.filter(i => i.kind === 'PROCEDURAL_CONCERN');
    expect(dedupeWithinAnalysis(procedural)).toHaveLength(1);
  });

  it('handles an empty or partial report without throwing or inventing items', () => {
    expect(mapAnalysisToWorkspace({}, source, { id: 'e', mode: 'basic' })).toEqual({ items: [], skipped: [] });
    const partial = mapAnalysisToWorkspace({ redFlags: [{ explanation: 'no quote' }] }, source, { id: 'p', mode: 'basic' });
    expect(partial.items).toHaveLength(0);
    expect(partial.skipped[0].reason).toBe('red_flag_without_quote');
  });

  it('parses only page and paragraph numbers the analyzer wrote', () => {
    expect(parseLocation('Page 3, paragraph 6')).toEqual({ page: 3, paragraph: 6 });
    expect(parseLocation('Somewhere')).toEqual({ page: null, paragraph: null });
  });

  it('hashes deterministically', () => {
    expect(stableHash('abc')).toBe(stableHash('abc'));
    expect(stableHash('abc')).not.toBe(stableHash('abd'));
  });
});
