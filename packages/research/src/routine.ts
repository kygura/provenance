/**
 * Research through a Claude Code routine (docs/research-routine.md).
 *
 * The full run sends the tokens it has no fresh report for to the routine's
 * API trigger. The routine researches them on the owner's subscription and
 * commits one file per token to `research/reports/<chain>/<address>.json`:
 * a report for tokens worth keeping, a skip marker for the rest. The next run
 * loads those files here, through the same validator and anchor check the API
 * path uses, and saves them like any other report.
 *
 * File contents are model output built from web pages: untrusted data. The
 * validator repairs or rejects them; nothing in them is executed or followed.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  clamp,
  type ChainAnalysis,
  type EvidenceItem,
  type ProvenanceReport,
  type RoutineConfig,
  type TokenSnapshot,
} from '@provenance/core';
import { mergeEvidence } from './analyst';
import { resolveAnchor } from './anchor';
import { validateReportDraft } from './schema';

/** What the routine writes into `promptVersion`'s place; the scorer treats it like a v5 report. */
export const ROUTINE_PROMPT_VERSION = 'routine-v1';
export const ROUTINE_MODEL_LABEL = 'claude-code-routine';
/** Bumped when the file contract below changes; the loader rejects other versions. */
export const ROUTINE_FILE_VERSION = 1;
/** The trigger's documented cap on `text`. */
export const ROUTINE_TEXT_LIMIT = 65_536;
/** First line of every payload; the routine's prompt keys on it. */
export const ROUTINE_PAYLOAD_HEADER = 'provenance research batch';

/**
 * One file per token. `verdict: 'report'` carries a ReportDraft in `report`
 * (the fields of PROVENANCE_TOOL_SCHEMA); `verdict: 'skip'` says the routine
 * looked and found nothing worth a report, so the token is not dispatched or
 * researched through the API again until the file is older than the reuse window.
 */
export interface RoutineReportFile {
  schemaVersion: number;
  tokenId: string;
  generatedAt: string;
  batchId?: string;
  verdict: 'report' | 'skip';
  reason?: string;
  report?: unknown;
}

export type RoutineLoad =
  | { kind: 'report'; report: ProvenanceReport; repairs: string[] }
  | { kind: 'skip'; reason: string; generatedAt: string }
  | { kind: 'missing' }
  | { kind: 'stale'; generatedAt: string }
  | { kind: 'invalid'; issues: string[] };

/** Path segments come from token ids; anything outside this set is refused, not escaped. */
const SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/;

export function reportPath(dir: string, tokenId: string): string | undefined {
  const cut = tokenId.indexOf(':');
  if (cut <= 0) return undefined;
  const chain = tokenId.slice(0, cut);
  const address = tokenId.slice(cut + 1);
  if (!SAFE_SEGMENT.test(chain) || !SAFE_SEGMENT.test(address)) return undefined;
  return join(dir, chain, `${address}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** EVM addresses differ only by checksum case; Solana ones are case-sensitive. */
function sameToken(a: string, b: string): boolean {
  if (a === b) return true;
  return a.includes(':0x') && a.toLowerCase() === b.toLowerCase();
}

/**
 * Parse one file's text into a report. Pure: the caller reads the file.
 * `maxAgeHours` is the reuse window; an older file is stale, so the token is
 * dispatched again rather than scored on an old read.
 */
export function parseRoutineReport(
  text: string,
  snapshot: TokenSnapshot,
  options: { maxAgeHours: number; now?: Date },
): RoutineLoad {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { kind: 'invalid', issues: [`not JSON: ${(error as Error).message}`] };
  }
  if (!isRecord(raw)) return { kind: 'invalid', issues: ['file is not a JSON object'] };
  const file = raw as Partial<RoutineReportFile>;

  if (file.schemaVersion !== ROUTINE_FILE_VERSION) {
    return { kind: 'invalid', issues: [`schemaVersion ${String(file.schemaVersion)}, expected ${ROUTINE_FILE_VERSION}`] };
  }
  if (typeof file.tokenId !== 'string' || !sameToken(file.tokenId, snapshot.tokenId)) {
    return { kind: 'invalid', issues: [`tokenId ${String(file.tokenId)} does not match ${snapshot.tokenId}`] };
  }
  const generatedAt = typeof file.generatedAt === 'string' ? file.generatedAt : '';
  if (!Number.isFinite(Date.parse(generatedAt))) {
    return { kind: 'invalid', issues: ['generatedAt missing or not a date'] };
  }
  const now = options.now ?? new Date();
  // Signed on purpose: hoursBetween is absolute and would call a future date old.
  const age = (now.getTime() - Date.parse(generatedAt)) / 3_600_000;
  // A file dated in the future is a clock or a forgery; either way not a read to trust.
  if (age < -1) return { kind: 'invalid', issues: [`generatedAt ${generatedAt} is in the future`] };
  if (age >= options.maxAgeHours) return { kind: 'stale', generatedAt };

  if (file.verdict === 'skip') {
    return { kind: 'skip', reason: typeof file.reason === 'string' ? file.reason.slice(0, 500) : '', generatedAt };
  }
  if (file.verdict !== 'report') {
    return { kind: 'invalid', issues: [`verdict ${String(file.verdict)}, expected report or skip`] };
  }

  const outcome = validateReportDraft(file.report, generatedAt);
  if (!outcome.draft) return { kind: 'invalid', issues: outcome.issues };

  const evidence: EvidenceItem[] = mergeEvidence(outcome.draft.evidence, []);
  const cited = evidence.filter((item) => item.url !== undefined && item.kind !== 'model-knowledge').length;
  // Same discount as the API path (analyst.ts): repairs cost 0.05 each, and a
  // read with no source the routine actually cited is a weaker claim.
  const penalty = outcome.repairs.length * 0.05;
  const report: ProvenanceReport = {
    ...outcome.draft,
    // The order-of-events test runs in code against the measured pool time,
    // whatever the routine concluded about it.
    anchor: resolveAnchor(outcome.draft.anchor, snapshot.metrics.poolCreatedAt, cited),
    tokenId: snapshot.tokenId,
    evidence,
    confidence: clamp(outcome.draft.confidence * (cited > 0 ? 1 : 0.7) - penalty, 0, 1),
    model: ROUTINE_MODEL_LABEL,
    promptVersion: ROUTINE_PROMPT_VERSION,
    generatedAt,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  };
  return { kind: 'report', report, repairs: outcome.repairs };
}

/** Read and parse the committed file for a token, if there is one. */
export function loadRoutineReport(
  dir: string,
  snapshot: TokenSnapshot,
  options: { maxAgeHours: number; now?: Date },
): RoutineLoad {
  const path = reportPath(dir, snapshot.tokenId);
  if (!path) return { kind: 'invalid', issues: [`token id ${snapshot.tokenId} cannot be a file path`] };
  if (!existsSync(path)) return { kind: 'missing' };
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return { kind: 'invalid', issues: [`unreadable: ${(error as Error).message}`] };
  }
  return parseRoutineReport(text, snapshot, options);
}

// ---- Dispatch ---------------------------------------------------------------

export interface RoutineToken {
  tokenId: string;
  chain: string;
  address: string;
  symbol: string;
  name: string;
  description?: string;
  socials?: unknown;
  pairUrl?: string;
  metrics: Record<string, unknown>;
  onchain?: Record<string, unknown>;
}

export interface RoutinePayload {
  batchId: string;
  runId: string;
  fileVersion: number;
  reportsDir: string;
  tokens: RoutineToken[];
}

function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null)) as Partial<T>;
}

/** The on-chain facts the organic read leans on; the routine can't measure these itself. */
function onchainFacts(chain: ChainAnalysis | undefined): Record<string, unknown> | undefined {
  if (!chain) return undefined;
  return compact({
    holderCount: chain.holderCount,
    top10Pct: chain.top10Pct,
    largestHolderPct: chain.largestHolderPct,
    creatorHoldingPct: chain.creatorHoldingPct,
    lpBurnedPct: chain.lpBurnedPct,
    lpLockedPct: chain.lpLockedPct,
    mintAuthorityActive: chain.mintAuthorityActive,
    freezeAuthorityActive: chain.freezeAuthorityActive,
    ownerRenounced: chain.ownerRenounced,
    earlyBuyPct: chain.sniping?.earlyBuyPct,
    fundedClusterPct: chain.funding?.clusteredPct,
    flags: chain.flags
      .filter((flag) => flag.severity !== 'info')
      .map((flag) => `${flag.code}: ${flag.detail}`.slice(0, 200)),
  });
}

export function routineToken(snapshot: TokenSnapshot, chain: ChainAnalysis | undefined): RoutineToken {
  const m = snapshot.metrics;
  return compact({
    tokenId: snapshot.tokenId,
    chain: snapshot.chain,
    address: snapshot.tokenAddress,
    symbol: snapshot.symbol,
    name: snapshot.name,
    description: snapshot.description?.slice(0, 600),
    socials: snapshot.socials,
    pairUrl: snapshot.pairs[0]?.url,
    metrics: compact({
      poolCreatedAt: m.poolCreatedAt,
      ageHours: m.ageHours,
      liquidityUsd: m.liquidityUsd,
      volume24hUsd: m.volume24hUsd,
      marketCapUsd: m.marketCapUsd,
      fdvUsd: m.fdvUsd,
      priceChange24h: m.priceChange24h,
    }),
    onchain: onchainFacts(chain),
  }) as RoutineToken;
}

/**
 * The trigger's `text`. Tokens are dropped from the end until it fits the
 * 65,536-character cap; the dropped ones are returned so they are not
 * recorded as dispatched.
 */
export function routinePayloadText(payload: RoutinePayload): { text: string; sent: string[]; dropped: string[] } {
  const tokens = [...payload.tokens];
  const dropped: string[] = [];
  for (;;) {
    const body = JSON.stringify({ ...payload, tokens });
    const text = `${ROUTINE_PAYLOAD_HEADER} ${payload.batchId}\nFollow docs/research-routine.md.\n${body}`;
    if (text.length <= ROUTINE_TEXT_LIMIT || tokens.length === 0) {
      return { text, sent: tokens.map((t) => t.tokenId), dropped };
    }
    dropped.unshift(tokens.pop()!.tokenId);
  }
}

export interface FireResult {
  ok: boolean;
  status?: number;
  sessionUrl?: string;
  error?: string;
}

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

/**
 * POST once to the routine's fire URL. Never throws. No retry: the endpoint
 * has no idempotency key, so a retry after a timeout could start a second
 * session on the same batch. A failed fire is recorded and the next run
 * decides (re-dispatch, or fall back to the API).
 */
export async function fireRoutine(
  config: Pick<RoutineConfig, 'triggerUrl' | 'triggerToken'>,
  text: string,
  fetchFn: FetchFn = fetch,
  timeoutMs = 20_000,
): Promise<FireResult> {
  if (!config.triggerUrl || !config.triggerToken) {
    return { ok: false, error: 'ROUTINE_TRIGGER_URL or ROUTINE_TRIGGER_TOKEN not set' };
  }
  try {
    const response = await fetchFn(config.triggerUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.triggerToken}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'experimental-cc-routine-2026-04-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      return { ok: false, status: response.status, error: `HTTP ${response.status}${detail ? `: ${detail}` : ''}` };
    }
    const body = (await response.json().catch(() => ({}))) as { claude_code_session_url?: unknown };
    const sessionUrl = typeof body.claude_code_session_url === 'string' ? body.claude_code_session_url : undefined;
    return { ok: true, status: response.status, sessionUrl };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
