/**
 * Free OPA Coach input caps (gap 3): file count, per-file size, total size. Paid paths are not capped here.
 */
import { describe, expect, it } from 'vitest';
import { handleRagQuery, opaInputTooLarge, OPA_MAX_FILES, OPA_MAX_FILE_CHARS, OPA_MAX_TOTAL_CHARS } from '../functions/api/rag-query';

const ok = async () => ({ text: 'a', model: 'm', durationMs: 1 });
const SESSION_ID = '0f8e6f0e-4444-4a4b-9c3d-123456789abc';
let counter = 0;
const freshIp = () => `input-ip-${Date.now()}-${++counter}`;

function ask(files: unknown[], focus = 'family-advocate', headers: Record<string, string> = {}) {
  return handleRagQuery(new Request('https://example.test/api/rag-query', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp(), ...headers },
    body: JSON.stringify({ query: 'custody hearing', focus, files }),
  }), {}, {
    authenticate: (async () => ({ status: 'denied' })) as never,
    generate: ok as never,
  });
}

describe('free OPA path input caps', () => {
  it('accepts a request at the file-count cap', async () => {
    const files = Array.from({ length: OPA_MAX_FILES }, (_, i) => ({ name: `f${i}.txt`, content: 'x' }));
    expect((await ask(files)).status).toBe(200);
  });

  it('refuses one file over the count cap with 413 OPA_INPUT_TOO_LARGE', async () => {
    const files = Array.from({ length: OPA_MAX_FILES + 1 }, (_, i) => ({ name: `f${i}.txt`, content: 'x' }));
    const res = await ask(files);
    expect(res.status).toBe(413);
    const json = await res.json();
    expect(json.code).toBe('OPA_INPUT_TOO_LARGE');
    expect(json.error).toContain(`up to ${OPA_MAX_FILES} files`);
  });

  it('accepts a file at the per-file cap and refuses one character over', async () => {
    expect((await ask([{ name: 'a.txt', content: 'x'.repeat(OPA_MAX_FILE_CHARS) }])).status).toBe(200);
    const res = await ask([{ name: 'a.txt', content: 'x'.repeat(OPA_MAX_FILE_CHARS + 1) }]);
    expect(res.status).toBe(413);
    expect((await res.json()).error).toContain('One file is too large');
  });

  it('refuses when the total across files is over the cap even though each file fits', async () => {
    const per = Math.floor(OPA_MAX_FILE_CHARS * 0.9);
    const files = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, content: 'y'.repeat(per) }));
    expect(per * 6).toBeGreaterThan(OPA_MAX_TOTAL_CHARS);
    const res = await ask(files);
    expect(res.status).toBe(413);
    expect((await res.json()).error).toContain('together are too large');
  });

  it('non-string content counts as zero characters, not as an error', () => {
    expect(opaInputTooLarge([{ name: 'a', content: undefined as never }, { name: 'b', content: 42 as never }])).toBeNull();
  });

  it('the caps apply only to the free path: a paid focus with the same files is not refused for size', async () => {
    const files = Array.from({ length: OPA_MAX_FILES + 1 }, (_, i) => ({ name: `f${i}.txt`, content: 'x' }));
    const res = await ask(files, 'evidentiary-auditor', { 'x-ps-session': SESSION_ID });
    expect(res.status).not.toBe(413);
  });
});
