/**
 * Accuracy of the Keyword Finder relevance check on the labelled set
 * (src/services/keyword-data/keyword-relevance.testset.json). Spends model money (ANTHROPIC_MODEL):
 * about one call per 40 keywords. Writes nothing to any database (memory cache).
 *
 *   npm run keyword-relevance:accuracy [-- [--model claude-haiku-5-5] [--prompt v2|v3|v4|v5] report.json]
 *
 * Without --model it uses the model the live check uses (KEYWORD_RELEVANCE_MODEL, else ANTHROPIC_MODEL).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { anthropicProviderCall } from '../services/model-call.js';
import { relevanceModel } from '../services/keyword-data/keyword-relevance.default.js';
import { checkRelevance, createMemoryRelevanceCache, RELEVANCE_PROMPT_DEF, RELEVANCE_SYSTEM_V2, RELEVANCE_SYSTEM_V3, RELEVANCE_SYSTEM_V4, RELEVANCE_SYSTEM_V5, RELEVANCE_SYSTEM_V6 } from '../services/keyword-data/keyword-relevance.js';

dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);
const here = path.dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(fs.readFileSync(path.join(here, '../services/keyword-data/keyword-relevance.testset.json'), 'utf8')) as {
  niches: Array<{ business: Record<string, string>; keywords: Array<[string, boolean, string]> }>;
};

const args = process.argv.slice(2);
const at = args.indexOf('--model');
const model = at >= 0 ? args[at + 1] : relevanceModel();
const pAt = args.indexOf('--prompt');
const promptName = pAt >= 0 ? args[pAt + 1] : null;
const PROMPTS: Record<string, string> = { v2: RELEVANCE_SYSTEM_V2, v3: RELEVANCE_SYSTEM_V3, v4: RELEVANCE_SYSTEM_V4, v5: RELEVANCE_SYSTEM_V5, v6: RELEVANCE_SYSTEM_V6 };
const promptText = promptName ? PROMPTS[promptName] : RELEVANCE_PROMPT_DEF.fallback;
if (!promptText) throw new Error(`--prompt must be one of ${Object.keys(PROMPTS).join(', ')}`);
const report = args.find((a, i) => !a.startsWith('--') && (at < 0 || i !== at + 1) && (pAt < 0 || i !== pAt + 1));

const rows: Array<{ business_type: string; keyword: string; category: string; expected: boolean; got: boolean | null; reason: string; ok: boolean }> = [];
let cost = 0;
for (const n of set.niches) {
  const r = await checkRelevance(n.keywords.map((k) => k[0]), n.business, { model, call: anthropicProviderCall, cache: createMemoryRelevanceCache(), log: () => {}, resolvePrompt: async () => ({ text: promptText, source: 'fallback' as const }) });
  cost += r.cost_usd ?? 0;
  for (const [keyword, expected, category] of n.keywords) {
    const v = r.verdicts.get(keyword)!;
    rows.push({ business_type: n.business.business_type, keyword, category, expected, got: v.customer_search, reason: v.reason, ok: v.customer_search === expected });
  }
}
const pct = (xs: typeof rows) => (xs.length ? Math.round((xs.filter((x) => x.ok).length / xs.length) * 1000) / 10 : 0);
const cats = [...new Set(rows.map((r) => r.category))];
console.log(`prompt ${promptName ?? 'default'}, model ${model}, temperature 0 where the model accepts it; ${rows.length} keywords; accuracy ${pct(rows)}% (${rows.filter((r) => r.ok).length}/${rows.length}); unchecked ${rows.filter((r) => r.got === null).length}; cost_usd ${cost.toFixed(4)}`);
for (const c of cats) console.log(`  ${c.padEnd(9)} ${pct(rows.filter((r) => r.category === c))}% (${rows.filter((r) => r.category === c && r.ok).length}/${rows.filter((r) => r.category === c).length})`);
const misses = rows.filter((r) => !r.ok);
console.log(misses.length ? 'misses:' : 'misses: none');
for (const m of misses) console.log(`  [${m.business_type}] "${m.keyword}" expected ${m.expected} got ${m.got} (${m.category}) — ${m.reason}`);
if (report) fs.writeFileSync(report, JSON.stringify({ model, accuracy_pct: pct(rows), cost_usd: cost, rows }, null, 2));
process.exit(0);
