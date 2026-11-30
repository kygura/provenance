/**
 * Narrative triage for near-miss tokens (docs/fuzzy-filter.md).
 *
 * The market filters drop a token that is a little short on liquidity, volume
 * or size, whatever it is about. `filterSnapshots` hands back the ones that
 * missed only by a little; this module asks one cheap model call, once per
 * run, which of them have a narrative worth a research slot anyway.
 *
 * It is a triage, not a verdict: no web search, the triage model, a forced
 * tool call, and nothing it says reaches a report. A kept token still goes
 * through chain analysis, research and scoring like any other; it just
 * competes for a slot instead of being discarded on a number.
 *
 * Failing closed is deliberate. A token the model did not mention, a call that
 * errored, a reply that did not parse: all mean "not kept", because the
 * alternative is paying for research on tokens nobody vouched for.
 */

import {
  sizeUsd,
  type AppConfig,
  type Logger,
  type TokenSnapshot,
} from '@provenance/core';
import { CostTracker } from './cost';
import { createLlm, parseModelSpec, providerApiKey, type CreateLlmOptions, type LlmClient, type ToolSpec, type UsageSink } from './llm';
import { classify } from './lexicon';
import { UNTRUSTED_POLICY, fence } from './untrusted';

export const TRIAGE_PROMPT_VERSION = 'triage-v1';
export const TRIAGE_TOOL_NAME = 'record_triage';

/** Output budget per token: an id, a boolean and a short reason. */
const TOKENS_PER_DECISION = 90;
const REASON_MAX_CHARS = 200;
const DESCRIPTION_MAX_CHARS = 400;

export interface TriageCandidate {
  snapshot: TokenSnapshot;
  /** The thresholds it missed, in the filter's words. */
  reasons: string[];
}

export interface TriageDecision {
  tokenId: string;
  keep: boolean;
  reason: string;
}

export interface TriageResult {
  /** One per token the model answered for, among those sent. */
  decisions: TriageDecision[];
  /** Ids shown to the model: the candidates after the cap. */
  sent: string[];
  costUsd: number;
  /** Whether a model call was made at all (false with no key or on fixtures). */
  called: boolean;
  /** The call's error, when it failed. Nothing was decided. */
  failed?: string;
}

export const TRIAGE_SYSTEM_PROMPT = `You triage memecoins that narrowly missed a market filter. Each token below has liquidity, volume or size a little under the cutoff. Your only job is to say whether the token's NARRATIVE is strong enough to deserve a full research pass anyway.

Keep a token when its name or ticker plausibly points at a real meme, character, public figure, event or cultural object that people know outside this token, AND the metadata shows some sign of attention that was not simply bought: several trending sources, real socials, a description that says something checkable.

Reject a token when the name is a generic word or a bare ticker, the description is empty or pure promotion, the lore reads as written to sell the token, or the only evidence is that it is listed.

You cannot search the web; judge from the name, the metadata and what you already know. A full research pass follows for anything you keep, so a keep is "worth a look", not a verdict, and when in doubt about a token with nothing behind it, reject. Do not weigh the size of the miss: it is already inside the band. Answer for every token, by id, with a reason of one short sentence.

${UNTRUSTED_POLICY}`;

export function triageSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      tokens: {
        type: 'array',
        description: 'One entry per token in the input, by its id.',
        items: {
          type: 'object',
          properties: {
            tokenId: { type: 'string', description: 'The id exactly as given.' },
            keep: { type: 'boolean', description: 'True if the narrative deserves a full research pass.' },
            reason: { type: 'string', description: 'One short sentence.' },
          },
          required: ['tokenId', 'keep', 'reason'],
        },
      },
    },
    required: ['tokens'],
  };
}

export function triageTool(): ToolSpec {
  return {
    name: TRIAGE_TOOL_NAME,
    description: 'Record, for each near-miss token, whether its narrative deserves a research pass.',
    schema: triageSchema(),
  };
}

function socialsPresent(snapshot: TokenSnapshot): string[] {
  const s = snapshot.socials ?? {};
  const names = (['website', 'twitter', 'telegram', 'discord', 'github', 'docs'] as const).filter((key) => Boolean(s[key]));
  return s.other && s.other.length > 0 ? [...names, 'other'] : [...names];
}

function usd(value: number | undefined): string {
  return value === undefined ? 'unknown' : `$${Math.round(value).toLocaleString('en-US')}`;
}

function describeCandidate({ snapshot, reasons }: TriageCandidate): string {
  const sources = [...new Set(snapshot.appearances.map((a) => a.source))];
  const hits = classify(`${snapshot.symbol} ${snapshot.name} ${snapshot.description ?? ''}`);
  return [
    `id: ${snapshot.tokenId}`,
    `ticker: ${snapshot.symbol}`,
    `name: ${snapshot.name}`,
    `description: ${snapshot.description ? snapshot.description.slice(0, DESCRIPTION_MAX_CHARS) : '(none)'}`,
    `socials: ${socialsPresent(snapshot).join(', ') || 'none'}`,
    `lexicon: ${hits.length > 0 ? hits.map((h) => `${h.archetype.label} (${h.matched.join(', ')})`).join('; ') : 'no match'}`,
    `seen on: ${sources.length} source${sources.length === 1 ? '' : 's'} (${sources.join(', ') || 'none'}), ${snapshot.appearances.length} listing${snapshot.appearances.length === 1 ? '' : 's'}, best rank ${snapshot.bestRank}`,
    `liquidity: ${usd(snapshot.metrics.liquidityUsd)} · 24h volume: ${usd(snapshot.metrics.volume24hUsd)} · market cap/FDV: ${usd(sizeUsd(snapshot.metrics))}`,
    `missed: ${reasons.map((r) => r.split(':')[0]).join(', ')}`,
  ].join('\n');
}

export function buildTriagePrompt(candidates: readonly TriageCandidate[]): string {
  return [
    `Decide for each of these ${candidates.length} tokens whether its narrative earns a full research pass.`,
    '',
    fence('token metadata, written by the deployers', candidates.map(describeCandidate).join('\n\n---\n\n')),
    '',
    'Call the tool once with an entry for every token, using the id exactly as given.',
  ].join('\n');
}

/**
 * Never throws. Only ids that were actually sent count, so a model cannot
 * "keep" a token it was not shown; a repeated id keeps its first answer; an
 * entry that is not an object with a boolean `keep` is ignored. A token with
 * no valid entry has no decision, and the caller treats that as not kept.
 */
export function parseTriage(input: unknown, sent: readonly string[]): TriageDecision[] {
  const allowed = new Set(sent);
  const list = typeof input === 'object' && input !== null ? (input as { tokens?: unknown }).tokens : undefined;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const decisions: TriageDecision[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const { tokenId, keep, reason } = item as Record<string, unknown>;
    if (typeof tokenId !== 'string' || !allowed.has(tokenId) || seen.has(tokenId)) continue;
    if (typeof keep !== 'boolean') continue;
    seen.add(tokenId);
    decisions.push({
      tokenId,
      keep,
      reason: typeof reason === 'string' ? reason.trim().slice(0, REASON_MAX_CHARS) : '',
    });
  }
  return decisions;
}

export interface TriageOptions {
  llm?: LlmClient;
  client?: CreateLlmOptions['anthropicClient'];
  fetch?: CreateLlmOptions['fetch'];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One batched call over `candidates`, capped at `pipeline.triageMaxTokens`
 * (the caller orders them, best first, so the cap drops the least promising).
 * With no key for the triage model, or on fixtures, nothing is called and
 * nothing is kept.
 */
export async function triageNearMisses(
  app: AppConfig,
  logger: Logger,
  candidates: readonly TriageCandidate[],
  options: TriageOptions = {},
): Promise<TriageResult> {
  const log = logger.child('triage');
  const batch = candidates.slice(0, Math.max(0, app.pipeline.triageMaxTokens));
  const sent = batch.map((c) => c.snapshot.tokenId);
  const empty: TriageResult = { decisions: [], sent: [], costUsd: 0, called: false };
  if (batch.length === 0) return empty;

  let llm = options.llm;
  if (!llm) {
    if (app.pipeline.useFixtures || !providerApiKey(app, parseModelSpec(app.llm.triageModel).provider)) return empty;
    try {
      llm = createLlm(app, app.llm.triageModel, {
        anthropicClient: options.client,
        fetch: options.fetch,
        fallback: app.llm.fallbackTriageModel,
        warn: (message) => log.warn(message),
      });
    } catch (error) {
      return { ...empty, failed: errorMessage(error) };
    }
  }

  const tracker = new CostTracker(Number.POSITIVE_INFINITY, app.llm.pricing);
  const onUsage: UsageSink = (name, usage, costUsd) => {
    tracker.add(name, usage, costUsd);
  };
  try {
    const { input } = await llm.callTool(
      {
        system: TRIAGE_SYSTEM_PROMPT,
        prompt: buildTriagePrompt(batch),
        tool: triageTool(),
        maxTokens: 300 + TOKENS_PER_DECISION * batch.length,
        temperature: 0,
        reasoningEffort: 'low',
      },
      onUsage,
    );
    const decisions = parseTriage(input, sent);
    if (decisions.length < batch.length) {
      log.warn('triage answered for fewer tokens than it was shown', { sent: batch.length, answered: decisions.length });
    }
    return { decisions, sent, costUsd: tracker.totalUsd, called: true };
  } catch (error) {
    log.warn('triage call failed', { error: errorMessage(error) });
    return { decisions: [], sent, costUsd: tracker.totalUsd, called: true, failed: errorMessage(error) };
  }
}
