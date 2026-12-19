export type AnswerPart = { type: 'text'; text: string } | { type: 'code'; text: string; lang: string };

/** Split an answer into plain text and ``` code blocks. An unclosed block (still streaming) counts as code. */
export function splitCode(answer: string): AnswerPart[] {
  const parts: AnswerPart[] = [];
  answer.split('```').forEach((chunk, i) => {
    if (i % 2 === 0) {
      const text = chunk.replace(/\*\*/g, '').trim(); // the card shows plain text
      if (text) parts.push({ type: 'text', text });
      return;
    }
    const nl = chunk.indexOf('\n');
    const lang = (nl === -1 ? chunk : chunk.slice(0, nl)).trim();
    const text = nl === -1 ? '' : chunk.slice(nl + 1).trimEnd();
    parts.push({ type: 'code', text, lang });
  });
  return parts;
}
