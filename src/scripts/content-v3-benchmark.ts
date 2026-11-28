/**
 * Case study 1 benchmark: "Case study 1: yoga studio, Santa Fe" (adopted 23 Nov 2026) through the
 * Content v3 chain, then its checks (CS1–CS19, CS-v; services/content-v3/benchmark/benchmark-checks.ts).
 *
 *   npm run v3:benchmark [-- --runs 3] [-- --plan live|fixed] [-- --seed 7] [-- --out <dir>]
 *   npm run v3:benchmark -- --rescore <dir>     the checks again on saved runs (no model calls)
 *
 * Inputs are the case study's: Business details, step 1, the owner's answers O1–O5, and its search
 * data, ranking headings and research as fixtures (no DataForSEO or Perplexity spend). The Planner
 * (live: on the fixtures; fixed: the case study's own plan, no call), Writer, Cleanup, Repair and
 * meta run for real, with the in-code prompt texts (the canonical file): no database is read.
 * The summary is pinned to a quick answer and the FAQ comes before the closing, as in the case
 * study; every other blueprint dimension is drawn from the seed (seeds --seed, --seed+1, …).
 *
 * Cost: about $0.35 a run (Planner, Writer, Cleanup, Repair when needed, meta).
 *
 * Output (git-ignored): data/v3-runs/benchmark-<timestamp>/ (or --out): run-<n>.json for each run,
 * summary.json, report.html (the checks per run, then each article) and review-sheet.html (the rows a
 * person must judge: CS1 names, CS6, CS8, CS9 / M5, CS13, CS17, CS18).
 *
 * Note: the case study's own examples appear in some 23 Nov prompt texts, so a pass here does not
 * show the gains carry over to other topics; the 10-keyword run does (npm run v3:ten-keywords).
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { runTestChain } from '../services/writer/test-chain.js';
import { runPlannerStep } from '../services/content-v3-steps/planner.step.js';
import { liveModelCall } from '../services/content-v3-steps/steps.default.js';
import { fallbackStepPromptResolver } from '../services/content-v3-steps/prompts.js';
import { generateArticleV3 } from '../services/writer/article.js';
import { anthropicProviderCall } from '../services/model-call.js';
import { config } from '../config/config.js';
import { contentV3Config } from '../config/content-v3.config.js';
import { CASE_STUDY_1 as cs } from '../services/content-v3/benchmark/case-study-1.js';
import { runBenchmarkChecks, type BenchmarkReport } from '../services/content-v3/benchmark/benchmark-checks.js';
import type { StepDeps } from '../services/content-v3-steps/step-common.js';

const arg = (name: string, fallback: string) => {
  const k = process.argv.indexOf(`--${name}`);
  return k > -1 && process.argv[k + 1] ? process.argv[k + 1] : fallback;
};
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

type Row = { run: number; seed: number; error?: string; report?: BenchmarkReport; r?: any };

/** --rescore: the checks again on the run-*.json files a run saved (after a check or threshold change). */
function rescore(dir: string): Row[] {
  const num = (f: string) => Number((f.match(/\d+/) ?? ['0'])[0]);
  const files = fs.readdirSync(dir).filter((f) => /^run-\d+\.json$/.test(f)).sort((a, b) => num(a) - num(b));
  return files.map((f) => {
    const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (r.error) return { run: r.run, seed: r.seed, error: r.error };
    const report = runBenchmarkChecks({
      html: r.content, validator: r.validator, audit: r.audit, plan: r.plan, writerJson: r.writer_json,
      postSize: cs.post_size, ctaUrl: cs.cta.url, sections: r.picks?.sections, faqCount: r.picks?.faq_count,
    });
    r.benchmark = report;
    fs.writeFileSync(path.join(dir, f), JSON.stringify(r, null, 2));
    return { run: r.run, seed: r.seed, report, r };
  });
}

async function main() {
  const rescoreDir = arg('rescore', '');
  if (rescoreDir) {
    const dir = path.resolve(rescoreDir);
    const rows = rescore(dir);
    const first = rows.find((x) => x.r)?.r;
    writeReports(dir, rows, { runs: rows.length, planMode: first?.plan_mode ?? 'live' });
    console.log(`Rescored ${rows.length} run(s) in ${dir}`);
    return;
  }
  const runs = Math.max(1, Math.min(10, Number(arg('runs', '3')) || 3));
  const planMode = arg('plan', 'live') === 'fixed' ? 'fixed' : 'live';
  const seed0 = Number(arg('seed', '7')) || 7;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const out = path.resolve(arg('out', path.join('data', 'v3-runs', `benchmark-${stamp}`)));
  fs.mkdirSync(out, { recursive: true });
  const cfg = contentV3Config();
  const rows: Row[] = [];

  for (let n = 1; n <= runs; n++) {
    const seed = seed0 + n - 1;
    const logs: string[] = [];
    const started = Date.now();
    console.log(`\n=== benchmark run ${n}/${runs} (seed ${seed}, plan ${planMode})`);
    try {
      const r = await runTestChain(
        {
          seed_keyword: cs.seed_keyword, niche: cs.niche, title: cs.title, post_size: cs.post_size, language: cs.language, reach: cs.reach, target_town: cs.target_town,
          business_name: cs.business_name, business_description: cs.business_description, stand_out: cs.stand_out, proof: cs.proof, ideal_client: cs.ideal_client,
          featured_service: cs.featured_service, business_pricing: cs.business_pricing, proof_level: cs.proof_level, tone: cs.tone, point_of_view: cs.point_of_view, cta: cs.cta,
          post_answers: cs.post_answers.map((a) => ({ ...a })), anything_else: cs.anything_else,
          fixtures: 'case-study-1', plan_mode: planMode, seed,
          pins: { summary: { form: 'quick_answer' }, order: 'faq_first' },
        },
        {
          searchData: async () => { throw new Error('fixtures expected'); },
          title: async () => { throw new Error('the title is given'); },
          research: async () => { throw new Error('fixtures expected'); },
          planner: (input) => runPlannerStep(input, { model: liveModelCall, resolvePrompt: fallbackStepPromptResolver, modelName: config.anthropicModel, maxAttempts: cfg.maxAttempts, timeoutMs: cfg.timeoutsMs.planner } as StepDeps),
          generate: (input) => generateArticleV3(input, {
            call: anthropicProviderCall, writerModel: config.anthropicWriteModel, metaModel: config.anthropicModel,
            writerTimeoutMs: cfg.timeoutsMs.writer, metaTimeoutMs: cfg.timeoutsMs.meta, maxAttempts: cfg.maxAttempts, targetCalibration: cfg.targetCalibration,
            cleanupMode: cfg.cleanupMode, repairMode: cfg.repairMode, cleanupTimeoutMs: cfg.timeoutsMs.cleanup, repairTimeoutMs: cfg.timeoutsMs.repair,
            runId: `benchmark_${n}`, log: (l: string) => { logs.push(l); console.log(l.slice(0, 300)); },
          }),
        },
      );
      const a = r.article!;
      const report = runBenchmarkChecks({
        html: a.content, validator: a.validator, audit: a.audit, plan: r.plan, writerJson: a.writer_json as { facts_used?: Array<{ from?: unknown }> } | null,
        postSize: cs.post_size, ctaUrl: cs.cta.url, sections: a.picks.sections, faqCount: a.picks.faq_count,
      });
      const cost = { ...a.cost, planner: r.step_cost.planner };
      const total = Object.values(cost).reduce((s: number, v) => s + (Number(v) || 0), 0);
      const record = {
        run: n, seed, plan_mode: planMode, models: { planner: config.anthropicModel, writer: config.anthropicWriteModel },
        title: r.title, plan: r.plan, picks: a.picks, content: a.content, meta: { title: a.meta_title, description: a.meta_description },
        validator: a.validator, audit: a.audit, cleanup: a.cleanup, repair: a.repair, owner_answers: a.owner_answers, linked_sources: a.linked_sources,
        writer_json: a.writer_json, benchmark: report, cost, cost_total: total, timings: { ...r.timings, ...a.timings, total_ms: Date.now() - started }, logs,
      };
      fs.writeFileSync(path.join(out, `run-${n}.json`), JSON.stringify(record, null, 2));
      rows.push({ run: n, seed, report, r: record });
      console.log(`→ checks ${JSON.stringify(report.summary)} · validator ${a.validator.passed ? 'pass' : 'fail'} · $${total.toFixed(3)} · ${Math.round((Date.now() - started) / 1000)} s`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      rows.push({ run: n, seed, error: message });
      fs.writeFileSync(path.join(out, `run-${n}.json`), JSON.stringify({ run: n, seed, error: message, logs }, null, 2));
      console.log(`run ${n} failed: ${message}`);
    }
  }

  writeReports(out, rows, { runs, planMode });
  const spent = rows.reduce((sum, x) => sum + (x.r?.cost_total ?? 0), 0);
  console.log(`\nOutput: ${out}\n  report.html, review-sheet.html, summary.json, run-*.json\n  total cost $${spent.toFixed(3)}`);
}

function writeReports(out: string, rows: Row[], o: { runs: number; planMode: string }) {
  const { runs, planMode } = o;
  // ---------------------------------------------------------------- summary.json
  const ids = rows.find((x) => x.report)?.report?.checks.map((c) => c.id) ?? [];
  const byRow = Object.fromEntries(ids.map((id) => [id, rows.map((x) => x.report?.checks.find((c) => c.id === id)?.status ?? 'error')]));
  const summary = {
    case_study: cs.id, runs, plan_mode: planMode, seeds: rows.map((x) => x.seed), out,
    per_row: byRow,
    totals: rows.map((x) => x.report?.summary ?? null),
    cost_total: rows.reduce((s, x) => s + (x.r?.cost_total ?? 0), 0),
  };
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));

  // ---------------------------------------------------------------- report.html
  const css = 'body{font:15px/1.55 system-ui,sans-serif;max-width:1100px;margin:0 auto;padding:24px;color:#1f2328}table{border-collapse:collapse;width:100%;margin:10px 0}th,td{border-bottom:1px solid #ddd;padding:5px 8px;text-align:left;vertical-align:top;font-size:14px}.pass{color:#1a7f37;font-weight:600}.fail{color:#b42318;font-weight:600}.warn{color:#9a6700;font-weight:600}.manual{color:#555}details{border:1px solid #ddd;border-radius:6px;padding:8px 12px;margin:8px 0}.art{border-left:3px solid #2f5bd3;padding:2px 14px}';
  const head = (t: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(t)}</title><style>${css}</style></head><body><h1>${esc(t)}</h1>`;
  let html = head('Case study 1 benchmark');
  const models = rows.find((x) => x.r)?.r?.models ?? { writer: config.anthropicWriteModel, planner: config.anthropicModel };
  html += `<p>${runs} run(s), Planner ${planMode}, seeds ${summary.seeds.join(', ')}, total cost $${summary.cost_total.toFixed(3)}. Writer ${esc(models.writer)}, Planner ${esc(models.planner)}.</p>`;
  html += '<table><tr><th>Row</th><th>Check</th>' + rows.map((x) => `<th>Run ${x.run}</th>`).join('') + '</tr>';
  for (const id of ids) {
    const label = rows.find((x) => x.report)?.report?.checks.find((c) => c.id === id)?.label ?? '';
    html += `<tr><td>${id}</td><td>${esc(label)}</td>` + rows.map((x) => {
      const c = x.report?.checks.find((k) => k.id === id);
      return c ? `<td class="${c.status}" title="${esc(c.detail)}">${c.status}</td>` : '<td class="fail">error</td>';
    }).join('') + '</tr>';
  }
  html += '</table>';
  for (const x of rows) {
    if (!x.report) { html += `<details open><summary>Run ${x.run}: failed</summary><p class="fail">${esc(x.error)}</p></details>`; continue; }
    html += `<details><summary>Run ${x.run} (seed ${x.seed}): ${esc(JSON.stringify(x.report.summary))} · $${x.r.cost_total.toFixed(3)}</summary><table>` +
      x.report.checks.map((c) => `<tr><td>${c.id}</td><td class="${c.status}">${c.status}</td><td>${esc(c.detail)}</td></tr>`).join('') +
      `</table><div class="art">${x.r.content}</div></details>`;
  }
  fs.writeFileSync(path.join(out, 'report.html'), html + '</body></html>');

  // ---------------------------------------------------------------- review-sheet.html
  const handRows: Array<[string, string]> = [
    ['CS1', 'Specifics other than figures (names, places, claims) all trace to the data'],
    ['CS6', 'Gaps the data leaves open stay open (no invented fabric, brand or schedule detail)'],
    ['CS8', 'Reader first: business details help the reader, spread through the body, never selling'],
    ['CS9 / M5', 'Swap test: would this article be wrong for another studio? (your verdict vs Cleanup\'s)'],
    ['CS13', 'Order and flow: each section follows from the one before'],
    ['CS17', 'One point per paragraph; general answer first, then the business'],
    ['CS18', 'Paraphrase: warnings kept at full strength, nothing softened'],
  ];
  let sheet = head('Case study 1: review sheet (rows judged by hand)');
  sheet += '<p>For each run, mark pass or fail and add a note. The automatic checks are in report.html.</p>';
  for (const x of rows.filter((y) => y.report)) {
    sheet += `<h2>Run ${x.run} (seed ${x.seed})</h2><table><tr><th>Row</th><th>Question</th><th>Pass / fail</th><th>Note</th></tr>` +
      handRows.map(([id, q]) => `<tr><td>${id}</td><td>${esc(q)}</td><td style="width:90px"></td><td style="width:280px"></td></tr>`).join('') +
      `</table><p>Cleanup's swap test: ${esc(x.r.audit?.swap_test?.pass ? 'pass' : 'fail')} (${esc(x.r.audit?.swap_test?.reason ?? '')})</p><div class="art">${x.r.content}</div>`;
  }
  fs.writeFileSync(path.join(out, 'review-sheet.html'), sheet + '</body></html>');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
