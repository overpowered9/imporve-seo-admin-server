/**
 * Live wiring for Research: the DB-tunable instructions (template content_v3_research, in-code
 * text as fallback, same rule as the step prompts) and the wizard-session storage (R8): a result is
 * kept for Regenerate Content and Change Image, keyed by title + keyword + town + language, so the
 * same article never pays Perplexity twice. A failed or skipped run is not stored.
 */
import { PromptManagementService } from '../prompt-management.service.js';
import type { ContentV3Store } from '../content-v3/store.js';
import { RESEARCH_PROMPT_DEF } from './prompt.js';
import { runResearch, type ResearchRequest, type ResearchResult, type ResearchDeps } from './research.service.js';
import { titleWithoutNumbers } from '../content-v3/planner-fallback.js';
import { supersededByCode } from '../content-v3/prompt-artifact.js';

let supersededWarned = false;

export async function liveResearchInstructions(svc: PromptManagementService = new PromptManagementService()): Promise<{ text: string; source: 'db' | 'fallback'; dbVersion?: number | null }> {
  try {
    const active = await svc.getPromptWithVersion(RESEARCH_PROMPT_DEF.templateType);
    if (active.text && active.text.trim()) {
      // R6: a value still labelled by migration 026 predates the changes of 23 Nov.
      if (supersededByCode(active.label, active.text, RESEARCH_PROMPT_DEF.fallback)) {
        if (!supersededWarned) {
          supersededWarned = true;
          console.warn(`[content-v3] ${RESEARCH_PROMPT_DEF.templateType} v${active.version}: stored 23 Nov artifact superseded by code text (run migration 029: npm run migrate:v3-prompts-nov23).`);
        }
        return { text: RESEARCH_PROMPT_DEF.fallback, source: 'fallback' };
      }
      return { text: active.text, source: 'db', dbVersion: active.version };
    }
  } catch {
    // No template yet (not seeded) or Mongo unavailable: the in-code text, which equals the doc.
  }
  return { text: RESEARCH_PROMPT_DEF.fallback, source: 'fallback' };
}

export function researchCacheKey(req: ResearchRequest): string {
  const n = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  // RO4 / DC6: a number-only change to the approved title ("7 signs" → "9 signs") keeps research.
  return [titleWithoutNumbers(req.title), n(req.seed_keyword), n(req.reach), n(req.target_town), n(req.language)].join('|');
}

export interface SessionResearch extends ResearchResult {
  cached: boolean;
}

export async function sessionResearch(
  store: ContentV3Store,
  ids: { userId: number; websiteId: number; sessionKey: string | null },
  req: ResearchRequest,
  deps: ResearchDeps = {},
): Promise<SessionResearch> {
  const key = researchCacheKey(req);
  if (ids.sessionKey) {
    const session = await store.getSession(ids.userId, ids.websiteId, ids.sessionKey);
    const hit = session?.research as { key?: string; result?: ResearchResult } | undefined;
    if (hit?.key === key && hit.result?.research) {
      console.log(`[research] session hit run=${ids.sessionKey}`);
      return { ...hit.result, cached: true };
    }
  }
  const result = await runResearch(req, { resolveInstructions: () => liveResearchInstructions(), runId: ids.sessionKey ?? undefined, ...deps });
  if (ids.sessionKey && result.status === 'ok' && result.research) {
    await store.mergeSession(ids.userId, ids.websiteId, ids.sessionKey, { research: { key, result } });
  }
  return { ...result, cached: false };
}
