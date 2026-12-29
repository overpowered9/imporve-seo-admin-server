/**
 * The admin tester's chain (POST /content-v3/article/test, no credits): search data → Title (only
 * when no title is given) → Research + ranking headings → Planner → regulated check → Writer →
 * Cleanup → validator → Repair → finishing, with the tester's blueprint pins (X1–X7). Nothing is
 * stored and no history is used, so pins and seeds repeat.
 *
 * 23 Nov additions:
 *   stage 'plan'   stops after the Planner and returns `plan_state` (title, plan with up to 10
 *                  owner questions, research, search data, ranking headings, regulated), so the
 *                  tester can show the owner questions like the wizard's step 2 (11.3);
 *   stage 'write'  takes that `plan_state` back with the owner's answers and runs blueprint →
 *                  finishing, with no new search data, research or Planner call (like RO8);
 *   stage 'full'   both, as before (default).
 *   fixtures       'case-study-1': the case study's search data, ranking headings and research,
 *                  so the benchmark runs without DataForSEO or Perplexity (admin only). With
 *                  plan_mode 'fixed' its Planner output is used too.
 *   post_answers, proof, toc_pref reach the Writer (they never did before).
 */
import type { SearchDataRequest, SearchDataResult } from '../search-data/search-data.service.js';
import type { TitleStepInput, TitleStepResult } from '../content-v3-steps/title.step.js';
import type { MappedResearch, ResearchRequest, ResearchResult } from '../research/research.service.js';
import type { PlannerStepInput, PlannerStepOutput, PlannerStepResult } from '../content-v3-steps/planner.step.js';
import { toResearchInput } from '../research/research.service.js';
import { fallbackPlan, minimumSizeFor } from '../content-v3/planner-fallback.js';
import { regulatedSuggestion } from '../content-v3/regulated-topics.js';
import { DEFAULT_SIZE_OPTIONS, type PostSize, type RankingHeadingsPage, type SearchDataInput } from '../content-v3-steps/types.js';
import { StepFailedError } from '../content-v3-steps/attempts.js';
import { mulberry32, type BlueprintPins } from '../blueprint/blueprint.js';
import type { RankingHeadingsResult } from '../search-data/ranking-headings.js';
import { CASE_STUDY_1 } from '../content-v3/benchmark/case-study-1.js';
import type { ArticleV3Input, ArticleV3Result } from './article.js';
import type { PointOfView } from './user-message.js';
import { pageTypeBrief, planPageInstruction, withPlanPage, type PlanPageBrief } from '../content-v3/plan-page.js';

export interface TestChainParams {
  seed_keyword: string;
  niche: string;
  title?: string;
  post_size: PostSize;
  language?: string;
  reach: 'local' | 'nationwide';
  target_town?: string;
  business_name?: string;
  business_description?: string;
  stand_out?: string;
  proof?: string;
  ideal_client?: string;
  featured_service?: string;
  business_pricing?: string;
  proof_level?: 'standard' | 'regulated';
  tone?: string;
  point_of_view?: PointOfView;
  cta?: { text?: string; url?: string; phone?: string };
  post_answers?: Array<{ question: string; answer: string }>;
  anything_else?: string;
  toc_pref?: 'auto' | 'include' | 'omit';
  pins?: BlueprintPins;
  seed?: number;
  /** Ask the Title and Planner steps for keyword data (used only when ISEO_V3_KEYWORD_DATA is on). */
  use_keyword_data?: boolean;
  stage?: 'full' | 'plan' | 'write';
  /** Stage 'write': what stage 'plan' returned. */
  plan_state?: PlanState;
  fixtures?: 'case-study-1';
  /** With fixtures: 'fixed' uses the case study's Planner output, 'live' runs the Planner. */
  plan_mode?: 'live' | 'fixed';
  /**
   * A keyword plan page (admin "Write this page"): its searches and questions lead the search data,
   * its local details join anything_else. See content-v3/plan-page.ts.
   */
  plan_page?: PlanPageBrief;
}

export interface PlanState {
  title: string;
  title_form: string | null;
  title_items: number | null;
  plan: PlannerStepOutput;
  plan_fallback: boolean;
  research: MappedResearch | null;
  research_status: string;
  search_data: SearchDataInput | null;
  ranking_headings: RankingHeadingsPage[];
  ranking_headings_status: string;
  regulated: ReturnType<typeof regulatedSuggestion>;
}

export interface TestChainDeps {
  searchData: (req: SearchDataRequest) => Promise<SearchDataResult>;
  title: (input: TitleStepInput) => Promise<TitleStepResult>;
  research: (req: ResearchRequest) => Promise<ResearchResult>;
  planner: (input: PlannerStepInput) => Promise<PlannerStepResult>;
  generate: (input: ArticleV3Input) => Promise<ArticleV3Result>;
  /** 2.1: optional; without it the Planner gets no <ranking_headings>. */
  rankingHeadings?: (meta: SearchDataResult['meta'], req: SearchDataRequest) => Promise<RankingHeadingsResult>;
  now?: () => number;
}

async function planPart(p: TestChainParams, deps: TestChainDeps, timings: Record<string, number>, t: () => number) {
  const town = p.reach === 'local' ? p.target_town : undefined;
  const fx = p.fixtures === 'case-study-1' ? CASE_STUDY_1 : null;
  const sdReq: SearchDataRequest = { seed_keyword: p.seed_keyword, language: p.language, reach: p.reach, target_town: town, not_about_location: p.reach === 'local' && !town };

  let s = t();
  const looked: SearchDataResult = fx
    ? { block: fx.search_data as SearchDataInput, meta: { mode: 'local', location_used: 'Santa Fe, NM', national_fallback: false, town_resolution: { status: 'not_needed' }, keyword_town: null, town_mismatch: null, calls: [], counts: { titles: 1, questions: 4, related: 4 }, local_domains: [...fx.local_domains], cost_usd: 0, ms: 0 } }
    : await deps.searchData(sdReq);
  timings.search_data = t() - s;
  const sd: SearchDataResult = p.plan_page ? { ...looked, block: withPlanPage(looked.block, p.plan_page, p.reach === 'local' ? 'local' : 'national') } : looked;

  let title = (p.title ?? '').trim();
  let titleStep: TitleStepResult | null = null;
  if (!title) {
    s = t();
    titleStep = await deps.title({ seed_keyword: p.seed_keyword, language: p.language, niche: p.niche, reach: p.reach, proof_level: p.proof_level, ideal_client: p.ideal_client, target_town: town, featured_service: p.featured_service, page_type: pageTypeBrief(p.plan_page), search_data: sd.block ?? undefined, max_list_items: 15, previous_titles: [], use_keyword_data: p.use_keyword_data });
    title = titleStep.output.title;
    timings.title = t() - s;
  }

  s = t();
  const [research, headings] = await Promise.all([
    fx
      ? Promise.resolve<ResearchResult>({ research: fx.research as unknown as MappedResearch, status: 'ok', attempts: 0, cost_usd: 0, ms: 0, prompt_version: 'fixture', request_meta: { domain_filter: [], user_location: null, effort: 'fixture', model: null, max_steps: null } })
      : deps.research({ title, seed_keyword: p.seed_keyword, language: p.language, niche: p.niche, featured_service: p.featured_service, reach: p.reach, target_town: town, people_also_ask: sd.block?.people_also_ask ?? [], local_domains: sd.meta.local_domains }),
    fx
      ? Promise.resolve<RankingHeadingsResult>({ pages: fx.ranking_headings as unknown as RankingHeadingsPage[], status: 'ok', used: 'national', tried: [], ms: 0 })
      : deps.rankingHeadings
        ? deps.rankingHeadings(sd.meta, sdReq).catch((): RankingHeadingsResult => ({ pages: [], status: 'unavailable', used: 'none', tried: [], ms: 0 }))
        : Promise.resolve<RankingHeadingsResult>({ pages: [], status: 'disabled', used: 'none', tried: [], ms: 0 }),
  ]);
  timings.research = t() - s;

  const lead = /^\s*(\d{1,2})\s+\S/.exec(title);
  const form = titleStep ? titleStep.output.form : lead ? 'numbered' : fx && title === fx.title ? fx.title_form : undefined;
  const items = titleStep ? titleStep.output.items : lead ? Number(lead[1]) : null;
  const minimum_size = minimumSizeFor(form, items);

  s = t();
  let planner: PlannerStepResult | null = null;
  let plan: PlannerStepOutput;
  if (fx && p.plan_mode === 'fixed') {
    plan = fx.plan as unknown as PlannerStepOutput;
  } else {
    try {
      planner = await deps.planner({
        title,
        seed_keyword: p.seed_keyword,
        language: p.language,
        niche: p.niche,
        reach: p.reach,
        proof_level: p.proof_level,
        ideal_client: p.ideal_client,
        target_town: town,
        featured_service: p.featured_service,
        page_type: pageTypeBrief(p.plan_page),
        business_description: p.business_description,
        stand_out: p.stand_out,
        proof: p.proof,
        search_data: sd.block ?? undefined,
        ranking_headings: headings.pages,
        research: research.research ? toResearchInput(research.research) : undefined,
        size_options: DEFAULT_SIZE_OPTIONS,
        // P3.data: <minimum_size> only for a numbered title.
        minimum_size: form === 'numbered' ? minimum_size : undefined,
        use_keyword_data: p.use_keyword_data,
      });
      plan = planner.output;
    } catch (err) {
      if (!(err instanceof StepFailedError)) throw err;
      plan = fallbackPlan({ seedKeyword: p.seed_keyword, title, minimumSize: minimum_size, searchData: sd.block });
    }
  }
  timings.planner = t() - s;

  const regulated = regulatedSuggestion({ businessProofLevel: p.proof_level, title, seedKeyword: p.seed_keyword, plannerRegulated: plan.regulated_topic, plannerReason: plan.regulated_reason });
  const state: PlanState = {
    title,
    title_form: form ?? null,
    title_items: items ?? null,
    plan,
    plan_fallback: !planner && !(fx && p.plan_mode === 'fixed'),
    research: research.research,
    research_status: research.status,
    search_data: sd.block,
    ranking_headings: headings.pages,
    ranking_headings_status: headings.status,
    regulated,
  };
  return { state, sd, titleStep, planner, research };
}

export async function runTestChain(p: TestChainParams, deps: TestChainDeps) {
  const now = deps.now ?? (() => Date.now());
  const timings: Record<string, number> = {};
  const t = () => now();
  const town = p.reach === 'local' ? p.target_town : undefined;
  const stage = p.stage ?? 'full';

  const planned = stage === 'write' && p.plan_state ? null : await planPart(p, deps, timings, t);
  const state: PlanState = planned ? planned.state : p.plan_state!;
  const planOut = {
    title: state.title,
    plan_state: state,
    /** Title and Planner cost (USD); the Writer's, Cleanup's, Repair's and meta's are on `article.cost`. */
    step_cost: { title: planned?.titleStep?.cost_usd ?? 0, planner: planned?.planner?.cost_usd ?? 0 },
    /** Whether each step asked for, and got, keyword data (null: the step did not run). */
    keyword_data: { title: planned?.titleStep?.keyword_data ?? null, planner: planned?.planner?.keyword_data ?? null },
    /** Which prompt variant each step ran (v1 / v2_keyword_data) and its version label. */
    step_prompts: { title: planned?.titleStep?.prompt ?? null, planner: planned?.planner?.prompt ?? null },
    search_data: planned ? { block: planned.sd.block, meta: planned.sd.meta } : { block: state.search_data, meta: null },
    research: {
      status: state.research_status,
      facts: state.research?.facts.length ?? 0,
      local_conditions: state.research?.local_conditions.length ?? 0,
      cost_usd: planned?.research.cost_usd ?? 0,
    },
    plan: state.plan,
    plan_fallback: state.plan_fallback,
    regulated: state.regulated,
    ranking_headings: { status: state.ranking_headings_status, pages: state.ranking_headings },
  };
  if (stage === 'plan') {
    return {
      ...planOut,
      article: null,
      timings,
      prompts: {
        ...(planned?.titleStep ? { 'Title — user message': planned.titleStep.messages.user } : {}),
        ...(planned?.planner ? { 'Planner — user message': planned.planner.messages.user } : {}),
      } as Record<string, string>,
    };
  }

  const s = t();
  const article = await deps.generate({
    title: state.title,
    seed_keyword: p.seed_keyword,
    language: p.language,
    niche: p.niche,
    reach: p.reach,
    target_town: town,
    featured_service: p.featured_service,
    business_description: p.business_description,
    ideal_client: p.ideal_client,
    business_name: p.business_name,
    stand_out: p.stand_out,
    proof: p.proof,
    toc_pref: p.toc_pref,
    business_pricing: p.business_pricing,
    business_proof_level: p.proof_level ?? 'standard',
    regulated_suggested: state.regulated.suggested && state.regulated.by !== 'business',
    regulated_choice: null,
    plan: state.plan,
    title_form: state.title_form,
    title_items: state.title_items,
    research: state.research,
    post_size: p.post_size,
    point_of_view: p.point_of_view,
    tone: p.tone,
    cta: p.cta,
    post_answers: p.post_answers?.filter((a) => a && a.answer?.trim()),
    anything_else: planPageInstruction(p.plan_page, p.anything_else),
    pins: p.pins,
    history: [],
    rng: p.seed !== undefined ? mulberry32(p.seed) : undefined,
  });
  timings.writer_and_meta = t() - s;

  return {
    ...planOut,
    article,
    timings,
    prompts: {
      ...(planned?.titleStep ? { 'Title — user message': planned.titleStep.messages.user } : {}),
      ...(planned?.planner ? { 'Planner — user message': planned.planner.messages.user } : {}),
      'Writer — system prompt (cached)': article.messages.system,
      'Writer — user message': article.messages.user,
    } as Record<string, string>,
  };
}
