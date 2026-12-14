import { describe, expect, it } from 'vitest';
import { parseAssistantReply, splitSentences, SUGGESTION_BLOCK_TAG } from '../shared/caseAssistant';

describe('case assistant parsing helpers (linear-time)', () => {
  it('splits sentences and keeps every character', () => {
    const text = 'The worker visited. She said "no!" Then (later) left? Yes...  done';
    const parts = splitSentences(text);
    expect(parts.join('')).toBe(text);
    expect(parts).toEqual(['The worker visited. ', 'She said "no!" ', 'Then (later) left? ', 'Yes...  ', 'done']);
  });

  it('handles text with no sentence end and long runs quickly', () => {
    expect(splitSentences('no terminator here')).toEqual(['no terminator here']);
    const long = 'a'.repeat(200_000);
    const t0 = Date.now();
    expect(splitSentences(long)).toEqual([long]);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('reads the suggestions block, tidies punctuation and strips quote wrappers', () => {
    const sources = [{ id: 'S1', type: 'passage' as const, documentKey: 'doc-1', documentName: 'Plan of Care', page: 2, text: 'The parent must attend weekly access visits.' }];
    const raw = `Visits are weekly [S1] [S9] .\n\n\`\`\`${SUGGESTION_BLOCK_TAG.toUpperCase()}  \n[{"kind":"QUESTION_FOR_LAWYER","title":"Access","details":"Ask how visits are set.","quote":"“The parent must attend weekly access visits.”","sourceIds":["S1"]}]\n\`\`\``;
    const parsed = parseAssistantReply(raw, sources);
    expect(parsed.answer).toBe('Visits are weekly [S1].');
    expect(parsed.removedCitations).toBe(1);
    expect(parsed.answer).not.toContain('```');
    expect(parsed.suggestions).toHaveLength(1);
    expect(parsed.suggestions[0].quote).toBe('The parent must attend weekly access visits.');
  });

  it('ignores a long run of spaces without slowing down', () => {
    const raw = `x${' '.repeat(100_000)}y`;
    const t0 = Date.now();
    parseAssistantReply(raw, []);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
