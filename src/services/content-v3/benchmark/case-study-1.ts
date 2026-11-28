/**
 * "Case study 1: yoga studio, Santa Fe" (Nathan, 20–23 Nov 2026): the benchmark inputs, as data.
 *
 * Run the chain with the inputs from steps 1, 2 and 6, and the research from step 4 (the case
 * study's own instruction). Used by `npm run v3:benchmark` and by the admin tester's
 * "Case study 1" preset (fixtures: 'case-study-1', admin only).
 *
 * Invented by the case study: the business, the owner, her details, her answers and all of the search
 * data (DataForSEO was not run). Real: S1–S21, each read on its source page between 20 and 23 Nov
 * 2026; the URLs below are those pages. Token numbers are the case study's own (S10 is the local
 * condition), so the finishing link step's choice can be compared with the benchmark's four links
 * (NCCIH, MyTopo, Cleveland Clinic, UCLA Health).
 *
 * One gap in today's data contract: Maya's Services field holds three services; only the featured one
 * reaches the Writer (<featured_service>). The drop-in price ($20) the benchmark article uses is kept
 * here in business_pricing, which code reads for the price check only; a run that states $20 is
 * reported by the "No invention" check.
 */
import type { MappedResearch, ResearchSource } from '../../research/research.service.js';
import type { PlannerStepOutput } from '../../content-v3-steps/planner.step.js';
import type { RankingHeadingsPage, SearchDataInput } from '../../content-v3-steps/types.js';

const NCCIH: ResearchSource = { url: 'https://www.nccih.nih.gov/health/yoga-what-you-need-to-know', title: 'Yoga: What You Need To Know', date: '2023-08' };
const CDC: ResearchSource = { url: 'https://www.cdc.gov/yellow-book/hcp/environmental-hazards-risks/high-altitude-travel-and-altitude-illness.html', title: 'High-Altitude Travel and Altitude Illness', date: '2025-04-23' };
const MYTOPO: ResearchSource = { url: 'https://geo.mytopo.com/feature/new-mexico/santa-fe/civil/2411821/city-of-santa-fe/', title: 'City of Santa Fe (USGS Elevation Point Query Service)', date: null };
const CLEVELAND: ResearchSource = { url: 'https://health.clevelandclinic.org/yoga-for-beginners', title: 'Yoga for beginners', date: '2026-05-18' };
const UCLA: ResearchSource = { url: 'https://www.uclahealth.org/news/article/yoga-beginners', title: 'Yoga for beginners', date: '2024-04-24' };
const YJ: ResearchSource = { url: 'https://www.yogajournal.com/practice/beginners/yoga-for-beginners/', title: 'Yoga for Beginners', date: '2026-11-12' };

type Fact = MappedResearch['facts'][number];
const fact = (token: string, claim: string, scope: Fact['scope'], source: ResearchSource): Fact => ({ token, claim, scope, conflict: false, service_price: false, source });

const FACTS: Fact[] = [
  fact('S1', 'The most common yoga injuries are sprains and strains; serious injuries are rare.', 'general', NCCIH),
  fact('S2', 'Emergency room visits for yoga injuries are more frequent in people 65 and older than in younger adults.', 'national', NCCIH),
  fact('S3', 'Beginners should avoid extreme practices such as headstands, shoulder stands, the lotus position and forceful breathing.', 'general', NCCIH),
  fact('S4', 'Hot yoga has special risks related to overheating and dehydration.', 'general', NCCIH),
  fact('S5', 'Practice yoga under the guidance of a qualified instructor.', 'general', NCCIH),
  fact('S6', 'Pregnant women, older adults and people with health conditions should talk with their health care provider and the yoga instructor about their needs.', 'general', NCCIH),
  fact('S7', '15.8% of U.S. adults practiced yoga in 2022, up from 5.0% in 2002.', 'national', NCCIH),
  fact('S8', 'At altitude, take only mild exercise for the first 48 hours.', 'general', CDC),
  fact('S9', "The body's first adjustment to altitude happens over the first 3 to 5 days after arrival.", 'general', CDC),
  fact('S11', 'Hatha suits beginners: it is focused on movement, with poses held a little longer. Restorative and yin are less intimidating than fast-paced classes.', 'general', CLEVELAND),
  fact('S12', 'A little yoga every day, even 10 minutes, is better than once every few weeks.', 'general', CLEVELAND),
  fact('S13', 'Props make poses more comfortable; stop if you feel pain.', 'general', CLEVELAND),
  fact('S14', "Tell the instructor you're a beginner and about any injuries or limitations; skip or modify any pose that causes pain.", 'general', UCLA),
  fact('S15', 'Most yoga classes have no dress code; clothing should be stretchy enough to move in.', 'general', YJ),
  fact('S16', "On a first visit to a studio you most likely don't need to bring anything; bring a water bottle; many studios rent mats.", 'general', YJ),
  fact('S17', 'A class may begin with breathing techniques; savasana is the rest at the end of each practice.', 'general', YJ),
  fact('S18', 'You have the right to decline hands-on adjustments.', 'general', YJ),
  fact('S19', 'Shoes are removed before entering the practice space.', 'general', YJ),
  fact('S20', 'Classes described as foundational, gentle or beginner are good options for starting out.', 'general', YJ),
  fact('S21', 'Yoga is an ancient practice rooted in Indian philosophy; it began as a spiritual practice and is described as meditative movement, combining meditative and physical elements.', 'general', NCCIH),
];
const LOCAL = [{ token: 'S10', claim: 'The City of Santa Fe sits at about 7,198 feet.', source: MYTOPO }];

export const CASE_STUDY_1_RESEARCH: MappedResearch = {
  facts: FACTS,
  follow_up_questions: [
    { question: 'Is yoga hard at high altitude?', source: CDC },
    { question: 'How many times a week should a beginner do yoga?', source: CLEVELAND },
  ],
  local_conditions: LOCAL,
  notes: 'S8 and S9 come from guidance on high-altitude travel, for places higher than Santa Fe. S10 comes from an aggregator page that quotes USGS; no city page with the elevation was found.',
  sources: Object.fromEntries([...FACTS, ...LOCAL].map((f) => [f.token, f.source])),
  dropped: { facts: 0, questions: 0, conditions: 0 },
};

export const CASE_STUDY_1_SEARCH_DATA: SearchDataInput = {
  location: 'Santa Fe, NM',
  national_fallback: false,
  ranking_titles: [{ text: 'The 10 best yoga studios in Santa Fe', scope: 'local' }],
  people_also_ask: [
    { text: 'What should I expect at my first yoga class?', scope: 'local' },
    { text: 'How many times a week should a beginner do yoga?', scope: 'local' },
    { text: 'Is yoga hard at high altitude?', scope: 'local' },
    { text: 'Do I need to bring my own mat?', scope: 'local' },
  ],
  related_searches: [
    { text: 'yoga for beginners santa fe', scope: 'local' },
    { text: 'santa fe yoga studios', scope: 'local' },
    { text: 'beginner yoga near me', scope: 'local' },
    { text: 'what to wear to yoga class', scope: 'local' },
  ],
};

export const CASE_STUDY_1_RANKING_HEADINGS: RankingHeadingsPage[] = [
  { scope: 'national', headings: ['What to wear', 'What to bring', 'What happens in class', 'Savasana'] },
  { scope: 'national', headings: ['Arrive early', 'Tell the teacher about injuries', 'Yoga etiquette'] },
  { scope: 'national', headings: ['Choosing a beginner class', 'What to wear', 'How often to practice'] },
];

/** The case study's Planner output (step 5), for `--plan fixed`. */
export const CASE_STUDY_1_PLAN: PlannerStepOutput = {
  article_type: 'question',
  type_reason: 'The title asks one question: what happens at a first class.',
  post_size: 'small',
  size_reason: 'Small · four body questions and three FAQ, each with a short answer',
  body_questions: [
    'What happens in a first class of the Casa Luz beginner series, from the 20-minute one-on-one to the end of class?',
    'What does the studio provide for a first class, and what should a beginner still bring or wear?',
    "How does Santa Fe's elevation, about 7,198 feet, change the first weeks of classes for someone who just moved here?",
    'How can a beginner in Santa Fe tell whether a yoga teacher suits them, and what training and experience does the teacher at Casa Luz have?',
  ],
  faq_questions: ['Do I need to bring my own mat?', 'How many times a week should a beginner do yoga?', 'Is hot yoga OK for beginners?', "Can I do yoga if I'm not flexible?"],
  searcher_profile: {
    situation: 'Has never taken a class, or stopped years ago. Looking at studios in Santa Fe.',
    main_concern: 'Being the least able person in the room, and not knowing the routine.',
    desired_outcome: 'Walk into a first class knowing what will happen.',
    readiness: 'comparing',
    their_words: ['first yoga class', 'beginner', 'what to wear', 'bring my own mat'],
    reassurance: 'Knowing that beginners rest and skip poses, and that the teacher expects it.',
  },
  ideal_client_gap: 'The searcher is still comparing, while the ideal client wants a weekly routine.',
  owner_questions: [
    'What actually happens in your first beginner class, minute by minute?',
    'What do new students most often worry about before their first class?',
    'How many classes a week do you suggest to beginners, and why?',
    'Have you seen the altitude affect new students who just moved here or are visiting? What do you tell them?',
    'What advice would you give someone coming to a beginners class for the first time?',
    'What makes a class unsuitable for a beginner?',
    "What do you do when someone can't do a pose?",
    'What do you provide, and what should people bring?',
    'Is there anything you ask people to avoid before class, such as eating?',
    'What does the one-on-one before the series cover?',
  ],
  regulated_topic: false,
  regulated_reason: '',
  demand_notes: null,
  overlap: null,
};

/** Steps 1, 2 and 6: Business details, wizard step 1 and the owner's answers (her wording kept). */
export const CASE_STUDY_1 = {
  id: 'case-study-1',
  seed_keyword: 'beginner yoga classes santa fe',
  language: 'English (US)',
  /** Stand-in niche used by the case study ("there is no yoga niche yet"), with Standard confirmed. */
  niche: 'wellness',
  reach: 'local' as const,
  target_town: 'Santa Fe',
  state_hint: 'NM',
  title: 'What to expect at your first beginner yoga class in Santa Fe',
  title_form: 'statement',
  post_size: 'small' as const,
  business_name: 'Casa Luz Yoga',
  ideal_client: 'Adults new to yoga, or coming back after years away, who want a steady weekly practice',
  business_description: 'Small yoga studio near the Railyard. Slow-paced hatha and vinyasa classes, a 4-week beginner series, and private sessions. Classes are capped at 12 people. Mats, blocks and straps are provided.',
  stand_out: 'Every beginner series starts with a 20-minute one-on-one before the first class. No heated classes.',
  proof: 'Teaching yoga since 2011. Registered with Yoga Alliance at the 500-hour level.',
  featured_service: 'Beginner series: 4 weeks, one class a week, $96.',
  business_pricing: 'Beginner series: 4 weeks, one class a week, $96. Drop-in class: $20. Private session: 60 minutes.',
  proof_level: 'standard' as const,
  tone: 'Friendly',
  point_of_view: 'i' as const,
  cta: { text: 'Book a beginner series', url: 'https://example.com/beginners' },
  post_answers: [
    { question: 'What actually happens in your first beginner class, minute by minute?', answer: 'we start lying down, just breathing for a few min. then slow standing stuff, sun salutes but slowed way down. last 10 min is savasana which is basically lying there. nobody is watching you, honestly' },
    { question: 'What do new students most often worry about before their first class?', answer: "that everyone else will be bendy and they'll be the stiff one. also not knowing where to put their mat or when to come in. I tell them come 10 min early and I'll set you up" },
    { question: 'How many classes a week do you suggest to beginners, and why?', answer: 'twice a week if they can. once is fine but you kind of start over each time. twice and it sticks' },
    { question: 'Have you seen the altitude affect new students who just moved here or are visiting? What do you tell them?', answer: "yes, people who just moved here get winded in sun salutes the first couple weeks. I tell them it's not fitness, it's the air. rest in child's pose whenever, drink water" },
    { question: 'What advice would you give someone coming to a beginners class for the first time?', answer: 'dont try to keep up with the person next to you. go at your pace, rest when you need. and wear something you can move in, nothing too baggy, it falls over your face in down dog. bare feet so no shoes needed' },
  ],
  anything_else: "parking is free in the lot behind us on weekends, weekdays it's street parking",
  search_data: CASE_STUDY_1_SEARCH_DATA,
  local_domains: ['directory.example'],
  ranking_headings: CASE_STUDY_1_RANKING_HEADINGS,
  research: CASE_STUDY_1_RESEARCH,
  plan: CASE_STUDY_1_PLAN,
} as const;

export type CaseStudy = typeof CASE_STUDY_1;
