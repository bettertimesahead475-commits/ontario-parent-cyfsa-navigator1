import { describe, expect, it, vi } from 'vitest';
import type { LocalWorkspaceRecord } from './localWorkspace';

const saved = vi.fn(async () => undefined);
vi.mock('./localWorkspace', () => ({ saveBrowserWorkspaceDocument: (...args: unknown[]) => saved(...(args as [])) }));
const { attachBinderText, missingSources, uniqueBinderSources } = await import('./binderSources');

const rec = (over: Partial<LocalWorkspaceRecord>): LocalWorkspaceRecord => ({
  owner: 'uid-1', caseId: 'case-1', key: over.filename ?? 'k', documentId: `id-${over.filename}`, filename: 'a.txt', mimeType: 'text/plain',
  originalContent: null, extractedText: '', savedAt: '2026-12-01T00:00:00Z', reports: {}, ...over,
} as LocalWorkspaceRecord);

describe('Binder sources for a Final Report', () => {
  it('sends a second copy of the same text once, whatever its name, page markers or spacing', () => {
    const a = rec({ filename: 'Synthetic affidavit.txt', extractedText: '[Page 1]\nThe parent attended.' });
    const b = rec({ filename: 'Affidavit copy.txt', extractedText: 'the parent   attended' });
    const c = rec({ filename: 'Log.txt', extractedText: 'A different synthetic log.' });
    expect(uniqueBinderSources([a, b, c])).toEqual({ include: [a, c], duplicates: [{ filename: 'Affidavit copy.txt', sameAs: 'Synthetic affidavit.txt' }] });
  });

  it('names the files without readable text and says which have a saved analysis', () => {
    const analysed = rec({ filename: 'Notes.pdf', reports: { basic: {} as never } });
    const blank = rec({ filename: 'Scan.jpg' });
    expect(missingSources([analysed, blank, rec({ filename: 'ok.txt', extractedText: 'text' })]))
      .toEqual([{ record: analysed, analysed: true }, { record: blank, analysed: false }]);
  });

  it('attaches a text file to that record in this browser only, keeping its case and identity', async () => {
    const target = rec({ filename: 'Notes.pdf', reports: { basic: {} as never } });
    await attachBinderText(target, new File(['Synthetic notes.\r\nSecond line.'], 'notes.txt', { type: 'text/plain' }));
    expect(saved).toHaveBeenCalledWith({ owner: 'uid-1', caseId: 'case-1' }, 'id-Notes.pdf', undefined, 'Synthetic notes.\nSecond line.');
  });

  it('refuses a file that is not text, or is empty, without saving anything', async () => {
    saved.mockClear();
    const target = rec({ filename: 'Notes.pdf' });
    await expect(attachBinderText(target, new File(['%PDF'], 'notes.pdf', { type: 'application/pdf' }))).rejects.toThrow(/text copy \(\.txt\) of Notes\.pdf/);
    await expect(attachBinderText(target, new File(['  '], 'empty.txt', { type: 'text/plain' }))).rejects.toThrow(/no readable text/);
    expect(saved).not.toHaveBeenCalled();
  });
});
