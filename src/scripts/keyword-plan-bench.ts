/**
 * Keyword plan benchmark (scorer: src/services/keyword-data/keyword-plan-bench.ts).
 *
 *   npm run bench:keyword-plan -- stored <planId>
 *       Score a plan already in the database (read only). Old plans have no keyword list saved,
 *       so coverage is scored from their pages only.
 *
 *   npm run bench:keyword-plan -- capture <name> --from-plan <planId> | --body <file.json>
 *       Record a case: the plan's own inputs (seed, service area, business), or a request body as the
 *       admin Keyword Plans form sends it, run through the same
 *       search a real plan runs (PAID: ~$0.55 of DataForSEO), and the page-one checks the current
 *       code asks for (7-day cache first, paid on a miss). Writes bench/keyword-plan/<name>.json.
 *       Nothing is written to keyword_plans.
 *
 *   npm run bench:keyword-plan -- capture <name> --from-log <planId>
 *       Free: a case from a plan already run, its search from the search log (030) and page one from
 *       the 7-day check cache. No cost per click in the log, so customer value is even.
 *
 *   npm run bench:keyword-plan -- run [name ...] [--live] [--no-model]
 *       Rebuild every recorded case with the code as it is now and score it. Page one comes from
 *       the case file; a keyword the case has no check for is treated as a failed check, unless
 *       --live, which checks it (cache, then paid) and adds it to the case. The grouping model is
 *       called for real (~$0.01 a case) unless --no-model. Each run is appended to
 *       bench/keyword-plan/history.jsonl.
 */
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { buildPlan, type PlanArea, type PlanPage } from '../services/keyword-data/keyword-plan.js';
import { BENCH_TARGET, scorePlanBench, type BenchScore } from '../services/keyword-data/keyword-plan-bench.js';
import type { FinderResult } from '../services/keyword-data/keyword-finder.service.js';
import type { SerpSignal } from '../services/keyword-data/serp-signal.service.js';
import type { BusinessContext } from '../services/keyword-data/keyword-relevance.js';

dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);

const DIR = path.resolve('bench/keyword-plan');

interface BenchCaseFile {
  name: string;
  recorded_at: string;
  from_plan: number | null;
  body: Record<string, unknown>;
  business: BusinessContext | null;
  where: { location_code: number; location_coordinate: string | null; language_code?: string };
  plan_area: PlanArea;
  ignore_words: string[];
  result: FinderResult;
  serp: Record<string, SerpSignal>;
  cost_usd: { search: number; checks: number };
}

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const opt = (f: string) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};

function printScore(label: string, s: BenchScore, verbose = true): void {
  const mark = s.total >= BENCH_TARGET ? 'PASS' : 'BELOW TARGET';
  console.log(`\n=== ${label}: ${s.total} / 100 (${mark}, target ${BENCH_TARGET}) ===`);
  for (const p of s.parts) {
    console.log(`  ${p.key.padEnd(9)} ${String(p.points).padStart(5)} / ${p.max}`);
    if (verbose) for (const n of p.notes.slice(0, 6)) console.log(`      - ${n}`);
    if (verbose && p.notes.length > 6) console.log(`      - … ${p.notes.length - 6} more`);
  }
}

function printPages(pages: PlanPage[]): void {
  pages.forEach((p, i) =>
    console.log(`  ${String(i + 1).padStart(2)}. [${p.page_type}${p.checked ? '' : ', unchecked'}] ${p.main_keyword}  (demand ${p.demand}, score ${p.score})${p.supporting.length ? `  + ${p.supporting.join(' | ')}` : ''}`),
  );
}

async function stored(planId: number): Promise<void> {
  const { default: sql } = await import('../data/db.js');
  const { ignoreWordsFor } = await import('../services/keyword-data/keyword-clean.js');
  const j = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
  try {
    const [p] = await sql`SELECT id, seed, business FROM keyword_plans WHERE id = ${planId}`;
    if (!p) throw new Error(`plan ${planId} not found`);
    const rows = await sql`SELECT * FROM keyword_plan_items WHERE plan_id = ${planId} ORDER BY position`;
    const pages: PlanPage[] = rows.map((r: any) => ({
      page_type: r.page_type,
      main_keyword: r.main_keyword,
      supporting: j(r.supporting) ?? [],
      demand_label: r.demand_label,
      demand: Number(r.demand ?? 0),
      demand_measured: true,
      chance: r.chance === null ? null : Number(r.chance),
      score: Number(r.score ?? 0),
      score_parts: j(r.score_parts) ?? {},
      outline: j(r.outline) ?? [],
      local_details: j(r.local_details) ?? [],
      map_firms: j(r.map_firms) ?? [],
      ai_summary: !!r.ai_summary,
      checked: !!r.checked,
    }));
    const business = (j(p.business) ?? null) as BusinessContext | null;
    const s = scorePlanBench({ pages, list: null, business, ignoreWords: ignoreWordsFor(p.seed, business?.niche, business?.business_type) });
    printScore(`plan ${planId} (${p.seed}, stored)`, s);
  } finally {
    await sql.end();
  }
}

function caseFiles(names: string[]): string[] {
  if (!fs.existsSync(DIR)) return [];
  const all = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
  return names.length ? all.filter((n) => names.includes(n)) : all;
}

const readCase = (name: string): BenchCaseFile => JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'));
const writeCase = (c: BenchCaseFile) => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, `${c.name}.json`), `${JSON.stringify(c, null, 1)}\n`);
};

async function liveChecker(where: BenchCaseFile['where']) {
  const { createCachedCheck, liveSerpCache } = await import('../services/keyword-data/keyword-serp-cache.js');
  const { createSerpSignalService } = await import('../services/keyword-data/serp-signal.service.js');
  const { getSerpClient } = await import('../services/keyword-data/keyword-finder.default.js');
  return createCachedCheck({ serp: createSerpSignalService({ client: getSerpClient() }), cache: liveSerpCache() }, where);
}

async function placer(business: BusinessContext | null, noModel: boolean) {
  if (noModel || !business) return undefined;
  const { createModelPlacement } = await import('../services/keyword-data/keyword-plan-grouping.js');
  const { relevanceModel } = await import('../services/keyword-data/keyword-relevance.default.js');
  return createModelPlacement({ model: relevanceModel(), ctx: business });
}

/** One rebuild of a case with today's code. */
async function rebuild(c: BenchCaseFile, opts: { live: boolean; noModel: boolean; quiet?: boolean }) {
  const live = opts.live ? await liveChecker(c.where) : null;
  let added = 0;
  const check = async (k: string): Promise<SerpSignal> => {
    const hit = c.serp[k];
    if (hit) return hit;
    if (!live) throw new Error(`no recorded page one for "${k}"`);
    const s = await live.check(k);
    c.serp[k] = s;
    added += 1;
    return s;
  };
  const lines: string[] = [];
  // The search's free "another place" step as today's code runs it: a case recorded before a fix
  // to that step is scored as the search would now return it.
  const { createPlaceFilter } = await import('../services/keyword-data/keyword-clean.js');
  const { serviceAreaFromRequest } = await import('../routes/keyword-finder.handler.js');
  const { placeFilterFor } = await import('../services/keyword-data/keyword-service-area.js');
  const body = c.body as Parameters<typeof serviceAreaFromRequest>[0] & { country_iso?: string; state_hint?: string };
  const filterArea = placeFilterFor(body.country_iso ?? 'us', serviceAreaFromRequest(body), body.state_hint);
  const place = filterArea ? createPlaceFilter(filterArea, new Set(c.ignore_words)) : null;
  const items = place ? c.result.items.filter((i) => i.is_seed || !place(i.keyword, i.intent).drop) : c.result.items;
  if (items.length < c.result.items.length) lines.push(`[bench] ${c.result.items.length - items.length} keywords naming another place left out by today's filter`);
  const plan = await buildPlan({ ...c.result, items }, c.plan_area, { check, place: await placer(c.business, opts.noModel), business: c.business, log: (l) => lines.push(l) }, new Set(c.ignore_words));
  if (live) c.cost_usd.checks = Number((c.cost_usd.checks + live.spent()).toFixed(6));
  return { plan, added, lines };
}

async function capture(name: string, planId: number | null, bodyFile?: string): Promise<void> {
  const { default: sql } = await import('../data/db.js');
  const { planInputs } = await import('../routes/keyword-plan.handler.js');
  const { siteDiscoverRequestSchema } = await import('../routes/keyword-finder.handler.js');
  const { getGeoService, getKeywordFinderService } = await import('../services/keyword-data/keyword-finder.default.js');
  const { nearMeTermsFromEnv } = await import('../services/keyword-data/keyword-near-me.js');
  const j = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
  try {
    let raw: unknown;
    if (bodyFile) raw = JSON.parse(fs.readFileSync(bodyFile, 'utf8'));
    else {
      const [p] = await sql`SELECT id, seed, country_iso, service_area, business FROM keyword_plans WHERE id = ${planId}`;
      if (!p) throw new Error(`plan ${planId} not found`);
      raw = { seed: p.seed, country_iso: p.country_iso, service_area: j(p.service_area) ?? {}, business: j(p.business) ?? undefined };
    }
    const body = siteDiscoverRequestSchema.parse(raw);
    const inputs = await planInputs({ geo: getGeoService, nearMeTerms: () => nearMeTermsFromEnv() }, body);
    console.log(`capturing "${name}" from ${bodyFile ?? `plan ${planId}`}: ${body.seed}, ${inputs.areaLabel ?? 'nationwide'} (paid search)…`);
    const result = await getKeywordFinderService().discover(inputs.discover);
    const c: BenchCaseFile = {
      name,
      recorded_at: new Date().toISOString(),
      from_plan: bodyFile ? null : planId,
      body: body as unknown as Record<string, unknown>,
      business: body.business ?? null,
      where: inputs.where,
      plan_area: inputs.planArea,
      ignore_words: [...inputs.ignoreWords],
      result,
      serp: {},
      cost_usd: { search: result.cost_usd, checks: 0 },
    };
    console.log(`  ${result.items.length} keywords + ${result.near_me.length} near me, $${result.cost_usd}`);
    // The page-one checks today's code asks for, recorded with the case.
    const { added } = await rebuild(c, { live: true, noModel: false });
    console.log(`  ${added} page-one checks recorded ($${c.cost_usd.checks} paid, the rest from the 7-day cache)`);
    writeCase(c);
    console.log(`  wrote ${path.join(DIR, `${name}.json`)}`);
  } finally {
    await sql.end();
  }
}

/**
 * A free case from a plan already run: its search as the search log (030) kept it, and page one
 * from the 7-day check cache. The log has no cost per click and no near-me figures, so customer
 * value is even across the plan; everything else is what the plan saw. No paid call is made.
 */
async function captureFromLog(name: string, planId: number): Promise<void> {
  const { default: sql } = await import('../data/db.js');
  const { businessCoordinate, planAreaFor } = await import('../routes/keyword-plan.handler.js');
  const { serviceAreaFromRequest, siteDiscoverRequestSchema } = await import('../routes/keyword-finder.handler.js');
  const { ignoreWordsFor } = await import('../services/keyword-data/keyword-clean.js');
  const j = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
  try {
    const [p] = await sql`SELECT id, seed, country_iso, service_area, business, area_label, rank_location_code FROM keyword_plans WHERE id = ${planId}`;
    if (!p) throw new Error(`plan ${planId} not found`);
    const body = siteDiscoverRequestSchema.parse({ seed: p.seed, country_iso: p.country_iso, service_area: j(p.service_area) ?? {}, business: j(p.business) ?? undefined });
    const [log] = await sql`SELECT results, dataforseo_cost_usd FROM keyword_finder_searches WHERE requested_town LIKE ${`plan ${planId}:%`} ORDER BY id DESC LIMIT 1`;
    if (!log) throw new Error(`no search log row for plan ${planId}`);
    const r = j(log.results) as { items: any[]; near_me: string[] };
    const seedKey = p.seed.trim().toLowerCase();
    const toItem = (x: any): FinderResult['items'][number] => ({
      keyword: x.k, is_seed: x.k === seedKey, national_volume: null, local_volume: x.scope === 'national' ? null : (x.vol ?? null), volume_used: x.vol ?? null,
      volume_scope: x.scope, keyword_difficulty: x.kd ?? null, difficulty_reported: x.kd ?? null, intent: x.intent ?? null, opportunity_score: x.score ?? null,
      light: x.light, light_label: '', serp: null, reason: '', long_tail: !!x.long_tail, relevance: null,
      ...(x.est !== undefined ? { estimated_demand: x.est, demand_source: x.est_src ?? null } : {}),
      ...(x.src ? { found_by: x.src } : {}), ...(x.var ? { variants: x.var } : {}),
    });
    const near = (r.near_me ?? []).map((k) => toItem({ k, light: 'green', scope: 'local', intent: 'transactional', vol: null, long_tail: true }));
    const result = {
      seed: p.seed, mode: 'list', items: r.items.map(toItem), level_used: null, country_location_code: 2840, notice: null, geo_ladder: [], keywords_without_data: 0,
      serp_checked: 0, cost_usd: Number(log.dataforseo_cost_usd ?? 0), cost_breakdown: {}, rules: {}, excluded: [], cleaned: { other_place: 0, firm_name: 0, variants_merged: 0 },
      relevance: { ran: true, prompt_version: null, kept: r.items.length, dropped: 0, unchecked: 0, cached: 0, cost_usd: 0 }, near_me: near,
    } as unknown as FinderResult;
    const area = serviceAreaFromRequest(body);
    const coordinate = businessCoordinate(body.country_iso, area, body.state_hint);
    const location = coordinate ? `geo:${coordinate}` : `loc:${p.rank_location_code}`;
    const cached = await sql`SELECT keyword, signal FROM keyword_serp_cache WHERE location = ${location}`;
    const serp: Record<string, SerpSignal> = {};
    for (const row of cached) serp[row.keyword] = j(row.signal) as SerpSignal;
    const c: BenchCaseFile = {
      name, recorded_at: new Date().toISOString(), from_plan: planId, body: body as unknown as Record<string, unknown>, business: body.business ?? null,
      where: { location_code: Number(p.rank_location_code), location_coordinate: coordinate, language_code: body.language_code },
      plan_area: planAreaFor(body.country_iso, area, p.area_label ?? null, body.state_hint, body.proof),
      ignore_words: [...ignoreWordsFor(body.seed, body.business?.niche, body.business?.business_type)],
      result, serp, cost_usd: { search: 0, checks: 0 },
    };
    writeCase(c);
    console.log(`wrote ${name}: ${result.items.length} keywords + ${near.length} near me from the search log, ${Object.keys(serp).length} cached page-one checks (${location})`);
  } finally {
    await sql.end();
  }
}

async function run(names: string[]): Promise<void> {
  const live = flag('--live');
  const noModel = flag('--no-model');
  const files = caseFiles(names);
  if (!files.length) throw new Error(`no cases in ${DIR}: record one with "capture <name> --from-plan <id>"`);
  const summary: Array<{ name: string; total: number }> = [];
  for (const name of files) {
    const c = readCase(name);
    const { plan, added, lines } = await rebuild(c, { live, noModel });
    if (added) writeCase(c);
    const s = scorePlanBench({ pages: plan.pages, list: [...c.result.items, ...c.result.near_me], business: c.business, ignoreWords: new Set(c.ignore_words), serp: new Map(Object.entries(c.serp)) });
    console.log(`\n##### ${name}: ${c.result.seed}, ${c.plan_area.label ?? 'nationwide'} — ${plan.pages.length} pages, ${plan.checks} checks (${plan.check_failures} without a recorded page one), grouping=${plan.grouping}`);
    for (const l of lines.filter((x) => /failed|grouping/.test(x)).slice(0, 5)) console.log(`  log: ${l}`);
    if (flag('--pages')) printPages(plan.pages);
    printScore(name, s);
    summary.push({ name, total: s.total });
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(
      path.join(DIR, 'history.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), case: name, total: s.total, parts: Object.fromEntries(s.parts.map((p) => [p.key, p.points])), pages: plan.pages.length, checks: plan.checks, grouping: plan.grouping, model: !noModel })}\n`,
    );
  }
  console.log('\n--- summary ---');
  for (const r of summary) console.log(`  ${r.name.padEnd(28)} ${r.total}`);
  const avg = summary.reduce((s, r) => s + r.total, 0) / summary.length;
  console.log(`  ${'average'.padEnd(28)} ${Math.round(avg * 10) / 10}   (target: every case ≥ ${BENCH_TARGET})`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = args;
  const names = rest.filter((a, i) => !a.startsWith('--') && !['--from-plan', '--from-log', '--body'].includes(rest[i - 1] ?? ''));
  if (cmd === 'stored') await stored(Number(rest[0]));
  else if (cmd === 'capture' && opt('--from-log')) await captureFromLog(rest[0], Number(opt('--from-log')));
  else if (cmd === 'capture') await capture(rest[0], opt('--from-plan') ? Number(opt('--from-plan')) : null, opt('--body'));
  else if (cmd === 'run') await run(names);
  else console.log('usage: stored <planId> | capture <name> --from-plan <planId> | run [name ...] [--live] [--no-model] [--pages]');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.stack : err);
    process.exit(1);
  },
);
