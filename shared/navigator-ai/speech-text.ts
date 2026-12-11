/**
 * Turns an answer into text that sounds right when spoken: no markdown, legal abbreviations expanded,
 * citation labels softened. Used by browser speech synthesis and by the server text-to-speech route.
 */
const SPOKEN: ReadonlyArray<[RegExp, string]> = [
  [/\bCYFSA\b/g, 'C Y F S A'],
  [/\bCAS\b/g, 'C A S'],
  [/\bOCL\b/g, 'O C L'],
  [/\bFLR\b/g, 'Family Law Rules'],
  [/\bLAO\b/g, 'Legal Aid Ontario'],
  [/\bss\.\s*(?=\d)/g, 'sections '],
  [/\bs\.\s*(?=\d)/g, 'section '],
  [/\bO\. Reg\.\s*/g, 'Ontario Regulation '],
  [/\bS\.O\.\s*(\d{4})/g, 'Statutes of Ontario $1'],
  [/\bv\.\s+/g, 'versus '],
  [/\be\.g\.\s*/gi, 'for example, '],
  [/\bi\.e\.\s*/gi, 'that is, '],
  [/\bp\.\s*(?=\d)/g, 'page '],
  [/\bpara\.\s*(?=\d)/g, 'paragraph '],
];

export function toSpeechText(markdown: string): string {
  let s = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]\n]{1,300})\]\([^)\s]{1,2000}\)/g, '$1')
    .replace(/\[S(\d{1,2})\]/g, '')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/^[ \t]*[-*•][ \t]+/gm, '')
    .replace(/^[ \t]*\d{1,3}\.[ \t]+/gm, '')
    .replace(/\[reference removed: not in the verified sources\]/g, '');
  for (const [re, rep] of SPOKEN) s = s.replace(re, rep);
  return s.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/([.!?:;,…]?)\n+/g, (_m, p: string) => (p ? `${p} ` : '. ')).trim();
}

/** Splits text into sentence-sized chunks so speech can start before the whole answer has arrived. */
export function speakableChunks(buffer: string, final: boolean): { chunks: string[]; rest: string } {
  const chunks: string[] = [];
  let rest = buffer;
  const re = /^([\s\S]{20,}?[.!?](?:["')\]]+)?)(\s+|$)/;
  for (;;) {
    const m = rest.match(re);
    if (!m || (!m[2] && !final)) break;
    chunks.push(m[1].trim());
    rest = rest.slice(m[0].length);
  }
  if (final && rest.trim()) { chunks.push(rest.trim()); rest = ''; }
  return { chunks, rest };
}
