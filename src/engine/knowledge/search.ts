// FTS5 keyword search over file chunks (TECH_DESIGN §7). No embeddings in V1.
import type { SqlExecutor } from '@/engine/contracts';
import type { KnowledgeChunk } from '@/shared/types';

/** English stop words plus common spoken-call fillers. */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  `a about above after again against all am an and any are aren as at be because been before being below between
  both but by can cannot could couldn did didn do does doesn doing don down during each few for from further had
  hadn has hasn have haven having he her here hers herself him himself his how i if in into is isn it its itself
  let me more most mustn my myself no nor not of off on once only or other ought our ours ourselves out over own
  same shan she should shouldn so some such than that the their theirs them themselves then there these they this
  those through to too under until up very was wasn we were weren what when where which while who whom why will
  with won would wouldn you your yours yourself yourselves s t d ll m re ve y
  also just get got getting can could may might must shall us one ones thing things something anything everything
  tell telling told say said saying explain describe give know knew think thought want wanted need needed
  um umm uh uhh uhm hmm mm mhm er erm ah oh eh huh okay ok yeah yes yep yup nope no nah right alright like
  well actually basically literally really sort kind kinda gonna wanna gotta lemme please thanks thank sorry
  hey hi hello guys anyway anyways mean see look listen great good sure cool fine stuff
  kya hai hain ka ki ke ko se mein me aur toh to bhi nahi nahin yeh ye woh wo haan han accha acha achha matlab na
  kaise kab kahan kaun kyun kyon tha thi the hoga hogi raha rahi rahe karo karna kar
  क्या है हैं था थी थे का की के को से में पर और तो भी नहीं यह ये वह वो हाँ हां कि जो कैसे कब कहाँ कौन क्यों`
    .split(/\s+/)
    .filter(Boolean),
);

const MAX_TERMS = 24;

/**
 * Build a safe FTS5 query from a spoken question: lowercase, strip punctuation, drop stop words,
 * dedupe, quote every token (so FTS operators like OR/NEAR/* or quotes in the input are inert),
 * join with OR. Returns null when nothing searchable is left.
 */
export function buildFtsQuery(question: string): string | null {
  const tokens = question
    .toLowerCase()
    .normalize('NFKC')
    // apostrophes inside words: "what's" -> "what s" (the "s" is a stop word)
    // keep combining marks (\p{M}) so Devanagari/Indic words stay whole
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .split(' ')
    .filter(Boolean);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const t of tokens) {
    if (STOP_WORDS.has(t)) continue;
    // length in code points, not UTF-16 units
    if ([...t].length < 2 && !/\p{N}/u.test(t)) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    kept.push(t);
    if (kept.length >= MAX_TERMS) break;
  }
  if (kept.length === 0) return null;
  return kept.map((t) => `"${t}"`).join(' OR ');
}

interface SearchRow {
  id: number;
  file_id: number;
  file_name: string;
  page: number | null;
  text: string;
  score: number;
}

/**
 * Doc §7's query joined with files for the name. Files still indexing or interrupted (hash '')
 * are excluded; the filter sits in the same query so it does not eat into the LIMIT.
 */
export const SEARCH_SQL = `
SELECT c.id AS id, c.file_id AS file_id, fi.name AS file_name, c.page AS page, c.text AS text,
       bm25(chunks_fts) AS score
FROM chunks_fts
JOIN chunks c ON c.id = chunks_fts.rowid
JOIN files fi ON fi.id = c.file_id
WHERE chunks_fts MATCH ? AND fi.hash <> ''
ORDER BY bm25(chunks_fts)
LIMIT ?`;

export async function searchChunks(db: SqlExecutor, question: string, limit = 4): Promise<KnowledgeChunk[]> {
  const query = buildFtsQuery(question);
  if (!query || limit <= 0) return [];
  const rows = await db.select<SearchRow>(SEARCH_SQL, [query, Math.floor(limit)]);
  return rows.map((r) => ({
    id: r.id,
    fileId: r.file_id,
    fileName: r.file_name,
    page: r.page,
    text: r.text,
    score: r.score,
  }));
}
