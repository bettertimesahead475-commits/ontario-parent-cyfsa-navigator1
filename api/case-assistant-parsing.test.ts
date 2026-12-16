import { describe, expect, it } from 'vitest';
import { buildAssistantContext, buildAssistantSystemPrompt, parseAssistantReply, splitSentences, SUGGESTION_BLOCK_TAG, type AssistantLawSection } from '../shared/caseAssistant';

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


describe('law library in the assistant context', () => {
  const law = (n: string, title: string, text: string): AssistantLawSection => ({ sectionNumber: n, title, text, authority: 'CYFSA', url: null });
  const library = [
    law('74', 'Child in need of protection', 'A child is in need of protection where there is a risk of physical harm.'),
    law('87', 'Publication ban', 'No person shall publish information that has the effect of identifying a child who is a witness or a participant in a hearing.'),
    law('125', 'Duty to report', 'A person who suspects a child is in need of protection shall report to a society.'),
  ];

  it('keeps at most three matching sections and none for unrelated small talk', () => {
    const ctx = buildAssistantContext({ query: 'Can I post about my child hearing online, is there a publication ban?', documents: [], findings: [], law: library });
    const lawSources = ctx.sources.filter((s) => s.type === 'law');
    expect(lawSources.length).toBeGreaterThan(0);
    expect(lawSources.length).toBeLessThanOrEqual(3);
    expect(lawSources[0].documentName).toBe('CYFSA s. 87');
    expect(ctx.grounded).toBe(false);

    const chat = buildAssistantContext({ query: 'What is a good movie for tonight?', documents: [], findings: [], law: library });
    expect(chat.sources).toEqual([]);
  });

  it('never turns a law-only citation into a case suggestion', () => {
    const ctx = buildAssistantContext({ query: 'publication ban identifying a child', documents: [], findings: [], law: library });
    const id = ctx.sources[0].id;
    const raw = `The CYFSA bans identifying a child [${id}].\n<${SUGGESTION_BLOCK_TAG}>[{"kind":"QUESTION_FOR_LAWYER","title":"Ask","details":"d","sourceIds":["${id}"]}]</${SUGGESTION_BLOCK_TAG}>`;
    const parsed = parseAssistantReply(raw, ctx.sources);
    expect(parsed.suggestions).toEqual([]);
  });

  it('keeps the legal and safety limits in the system prompt', () => {
    const sys = buildAssistantSystemPrompt();
    expect(sys).toMatch(/not a lawyer/);
    expect(sys).toMatch(/9-8-8/);
    expect(sys).toMatch(/identifies a child/);
  });
});

describe('long text with no sentence ends', () => {
  it('keeps the end of a long table-like block as its own passages instead of cutting it off', async () => {
    const { splitIntoPassages, chunkAtSpaces } = await import('../shared/caseAssistant');
    const row = (i: number) => `row ${i} visit notes unchanged`;
    const block = Array.from({ length: 120 }, (_, i) => row(i)).join(' ') + ' final row court date March 3 2027';
    const passages = splitIntoPassages({ key: 'doc-1', name: 'Table (synthetic).pdf', text: block } as any);
    expect(passages.length).toBeGreaterThan(1);
    expect(passages.some((p) => p.text.includes('court date March 3 2027'))).toBe(true);
    expect(passages.every((p) => p.text.length <= 900)).toBe(true);
    expect(chunkAtSpaces(block, 900).join(' ')).toBe(block);
  });
});
