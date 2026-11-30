import { type Chain, normalizeChain } from './chains';
import type { SourceId } from './market';
import { SOCIAL_PLATFORMS, type SocialPlatform } from './social';

export interface SourceConfig {
  id: SourceId;
  enabled: boolean;
  /** Max rows to take from this source per run. */
  limit: number;
  /** Milliseconds between requests to this source. */
  rateLimitMs: number;
}

export interface PipelineConfig {
  /** Chains to keep. Empty array means keep everything. */
  chains: Chain[];
  sources: SourceConfig[];
  /** Tokens surviving triage that get the full chain + LLM treatment. */
  maxTokensPerRun: number;
  /** Minimum USD liquidity to bother analysing. */
  minLiquidityUsd: number;
  /** Minimum 24h USD volume to bother analysing. */
  minVolume24hUsd: number;
  /** Skip tokens whose pool is younger than this; nothing to research yet. */
  minPoolAgeHours: number;
  /**
   * Soft ceiling on the larger of market cap and FDV. Tokens above it are kept
   * but go to the back of their chain's queue for the per-run cap; tokens past
   * `MARKET_CAP_HARD_FACTOR` times it have had their run (PEPE, SPX) and are
   * dropped. Size, not age, so an old token nobody found yet still counts.
   * 0 turns it off.
   */
  maxMarketCapUsd: number;
  /**
   * Fuzzy band around the liquidity, volume and market-cap-drop thresholds, as
   * a fraction (0.4 = 40%). A token that misses only those, and by less than
   * this, is a near-miss: a cheap model call decides on its narrative whether
   * it still gets a slot (docs/fuzzy-filter.md). 0 turns the band off.
   */
  fuzzyTolerance: number;
  /** Most near-misses sent to the narrative triage call per run. */
  triageMaxTokens: number;
  /** A near-miss the triage rejected is not shown to the model again for this long. */
  triageCooldownHours: number;
  /** Skip re-running the LLM on a token analysed within this window. */
  reanalyseAfterHours: number;
  /** Alert when the composite score is at or above this. */
  alertScoreThreshold: number;
  dryRun: boolean;
  /** Read from fixtures instead of the network. Used by tests and offline dev. */
  useFixtures: boolean;
}

/**
 * Where a model is served. `anthropic` uses the Messages API; everything else
 * speaks the OpenAI chat-completions dialect, each with its own way (or none)
 * of searching the web.
 */
export const LLM_PROVIDERS = [
  'anthropic',
  'openai',
  'openrouter',
  'moonshot',
  'qwen',
  'deepseek',
  'openai-compatible',
] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

export interface ModelSpec {
  provider: LlmProvider;
  model: string;
}

const INFERRED: ReadonlyArray<[RegExp, LlmProvider]> = [
  [/^claude-/, 'anthropic'],
  [/^(gpt-|o\d|chatgpt-)/, 'openai'],
  [/^(kimi-|moonshot-)/, 'moonshot'],
  [/^qwen/, 'qwen'],
  [/^deepseek-/, 'deepseek'],
];

/**
 * `provider:model` parsing. A bare id keeps working (`LLM_MODEL=claude-opus-5`
 * predates provider prefixes), with the provider inferred from well-known
 * prefixes.
 */
export function parseModelSpec(spec: string): ModelSpec {
  const trimmed = spec.trim();
  const colon = trimmed.indexOf(':');
  if (colon > 0) {
    const prefix = trimmed.slice(0, colon).toLowerCase();
    if ((LLM_PROVIDERS as readonly string[]).includes(prefix)) {
      return { provider: prefix as LlmProvider, model: trimmed.slice(colon + 1).trim() };
    }
  }
  for (const [pattern, provider] of INFERRED) {
    if (pattern.test(trimmed)) return { provider, model: trimmed };
  }
  // An `org/model` id is OpenRouter's naming; nothing else in the list uses it.
  if (trimmed.includes('/')) return { provider: 'openrouter', model: trimmed };
  return { provider: 'anthropic', model: trimmed };
}

/** Anthropic model each role runs on under Anthropic-first (the default with an Anthropic key). */
export const ANTHROPIC_ROLE_MODELS = {
  model: 'claude-sonnet-5',
  extractModel: 'claude-sonnet-5',
  triageModel: 'claude-sonnet-5',
} as const;

/**
 * Gatherer under Anthropic-first when LLM_SEARCH_MODEL is unset: Haiku runs the
 * token-heavy search pass, and Sonnet (`model`) judges both verdicts from its
 * notes (the gather/judge split in docs/deploy.md).
 */
export const ANTHROPIC_SEARCH_MODEL = 'claude-haiku-5-5';

type RoleModels = Pick<LlmConfig, 'model' | 'extractModel' | 'triageModel'>;
type RoleFallbacks = Pick<LlmConfig, 'fallbackModel' | 'fallbackExtractModel' | 'fallbackTriageModel'>;

/**
 * Anthropic-first, on by default whenever an Anthropic key is set
 * (LLM_ANTHROPIC_FIRST=false turns it off): a role configured for another
 * provider runs on that role's Anthropic model, and keeps its own spec as the
 * fallback used when Anthropic fails at runtime (credits, auth, rate limit,
 * overload). Claude models set explicitly are kept, falling back to the Kimi
 * default. A fallback whose provider has no key is dropped.
 */
function anthropicFirst(llm: RoleModels, hasKey: (spec: string) => boolean): RoleModels & RoleFallbacks {
  const role = (key: keyof RoleModels): [string, string | undefined] => {
    const spec = llm[key];
    const claude = parseModelSpec(spec).provider === 'anthropic';
    const fallback = claude ? DEFAULT_ROLE_MODELS[key] : spec;
    return [claude ? spec : ANTHROPIC_ROLE_MODELS[key], hasKey(fallback) ? fallback : undefined];
  };
  const [model, fallbackModel] = role('model');
  const [extractModel, fallbackExtractModel] = role('extractModel');
  const [triageModel, fallbackTriageModel] = role('triageModel');
  return { model, extractModel, triageModel, fallbackModel, fallbackExtractModel, fallbackTriageModel };
}

export interface LlmProviderConfig {
  apiKey?: string;
  /** Override for the provider's default API root. Required for `openai-compatible`. */
  baseUrl?: string;
  /** Anthropic only: sent as anthropic-workspace-id, required by keys not scoped to a workspace (sk-ant-usr-…). */
  workspaceId?: string;
}

/** The cheap Kimi: extraction and the per-launch anchor check run on it. */
export const DEFAULT_LLM_MODEL = 'moonshot:kimi-k2.6';

/**
 * Non-Anthropic model per role: Kimi K3 researches (multi-step search with
 * Exa), K2.6 copies notes into the schema and runs the fast anchor check. The
 * models themselves without an Anthropic key (or LLM_ANTHROPIC_FIRST=false),
 * the runtime fallback under Anthropic-first. Any LLM_*_MODEL var overrides
 * its role.
 */
export const DEFAULT_ROLE_MODELS = {
  model: 'moonshot:kimi-k3',
  extractModel: DEFAULT_LLM_MODEL,
  triageModel: DEFAULT_LLM_MODEL,
} as const;

export interface LlmConfig {
  /**
   * Model used for the deep provenance synthesis, as `provider:model` or a bare
   * id whose provider is inferred (`claude-*` -> anthropic, `gpt-*` -> openai,
   * `kimi-*` -> moonshot, `qwen*` -> qwen, `deepseek-*` -> deepseek).
   */
  model: string;
  /**
   * Model for the extraction pass (notes -> typed report). No web search, so a
   * cheap model does the job; defaults to `model`.
   */
  extractModel: string;
  /** Cheaper model for triage/classification passes. Same spec format as `model`. */
  triageModel: string;
  /**
   * Gather/judge split (`LLM_SEARCH_MODEL`). When set, this cheaper model runs
   * the web-search pass and only gathers dated evidence; `model` then judges
   * both verdicts from those notes in one structured call, and `extractModel`
   * is not used. Unset keeps the single-researcher flow. Not swapped by
   * Anthropic-first: naming it is already the choice.
   */
  searchModel?: string;
  /**
   * Under Anthropic-first, the non-Anthropic spec each role switches to when
   * Anthropic fails at runtime (credits exhausted, auth, rate limit, overload,
   * network). Undefined when the role's model is not Anthropic-first or the
   * fallback provider has no key.
   */
  fallbackModel?: string;
  fallbackExtractModel?: string;
  fallbackTriageModel?: string;
  providers: Record<LlmProvider, LlmProviderConfig>;
  /**
   * Price overrides, USD per million tokens, keyed by model id (without the
   * provider prefix). Parsed from `LLM_PRICING="gpt-5.4-mini=0.75/4.5,..."`.
   */
  pricing: Record<string, { inputPerMTok: number; outputPerMTok: number }>;
  maxOutputTokens: number;
  /** Hard ceiling on spend per run; the pipeline stops analysing past it. */
  maxCostUsdPerRun: number;
  /**
   * Ceiling on spend across every run (both lanes) in the trailing 24 hours;
   * 0 turns it off. A run's budget is the smaller of the two. Without it, a
   * faster cadence multiplies the worst case by the number of runs.
   */
  maxCostUsdPerDay: number;
  temperature: number;
  /**
   * Ceiling on server-side web searches in one token's research pass. The
   * single biggest lever on both cost and research depth — eight is enough to
   * date a meme and find two prior cycles without wandering.
   */
  maxWebSearches: number;
  /**
   * Where non-Anthropic models search. `exa` (the default, when EXA_API_KEY is
   * set) gives the model a `web_search` function backed by Exa; `native` uses
   * the provider's own tool (OpenRouter's plugin, Kimi's `$web_search`).
   * Anthropic always uses its server-side tool.
   */
  searchBackend: 'exa' | 'native';
}

/**
 * The launch lane: where tokens are judged, at their first pool rather than
 * once they trend. Thresholds are hard filters that keep garbage away from the
 * anchor check, not score inputs. Defaults assume a run every 30 minutes: a
 * launch that fails a filter early (too few holders yet) is retried on every
 * run while it is inside `lookbackHours`.
 */
export interface LaunchConfig {
  enabled: boolean;
  /** How far back to read factory events on each run. */
  lookbackHours: number;
  /**
   * New pools hydrated per run, newest first. Sized to cover the whole lookback
   * window (about 160 pools per 6 h on Ethereum + Base, Oct 2026), so a pool
   * that was too thin on one run is still re-read on the next instead of being
   * pushed out by fresher ones.
   */
  maxCandidates: number;
  /**
   * The deepest indexed pool older than this means an established token
   * opening a new pool, not a launch.
   */
  maxAgeHours: number;
  /** Tokens given chain analysis and an anchor check per run. */
  maxCatalogPerRun: number;
  /** Unlike the trending filter, unknown liquidity is a rejection here. */
  minLiquidityUsd: number;
  minHolderCount: number;
  /** Top-10 non-LP concentration ceiling, percent. */
  maxTop10Pct: number;
  /**
   * Ceiling on supply bought in the first blocks of trading, percent. Catches
   * snipes spread across wallets, which the top-10 ceiling misses. Unknown
   * (the scan did not reach trading start) is a rejection like any other.
   */
  maxSnipedPct: number;
  /**
   * Ceiling on supply bought by early wallets that share a funder, percent.
   * Catches cabals that buy over minutes rather than blocks. Unknown (no
   * `ETHERSCAN_API_KEY`, or the lookup failed) is not a rejection: the trace
   * is optional data, unlike the sniping read.
   */
  maxClusteredPct: number;
  /** Reject when LP burn/lock could not be measured, not only when it is low. */
  requireLpSecured: boolean;
  /** Burned + locked LP share required to count as secured, percent. */
  minLpSecuredPct: number;
  /** An active entry that has not expressed after this long goes dormant. */
  dormantAfterHours: number;
  /** Web searches allowed per fast anchor check. */
  maxAnchorSearches: number;
  /** Run the full provenance research on anchored launches, at launch. */
  researchAnchored: boolean;
}

/**
 * Crypto-social sightings from Elfa's trending contract-address feeds. Optional:
 * with no key the step is skipped and nothing else changes. Defaults fit Elfa's
 * free tier (1,000 credits a month): two feeds at one credit each, every two
 * hours, is about 720, leaving room for hypertrade's collector on the same key.
 */
export interface SocialConfig {
  elfaApiKey?: string;
  /**
   * Minimum hours between fetches, measured across runs. Without it the
   * 30-minute launch lane alone would spend about 2,900 credits a month.
   */
  minIntervalHours: number;
  /** Elfa's `minMentions`: contracts below it are not returned. */
  minMentions: number;
  /** Rows per feed per fetch. One page is one credit. */
  pageSize: number;
  platforms: SocialPlatform[];
  rateLimitMs: number;
}

export interface ChainRpcConfig {
  solana: string[];
  ethereum: string[];
  base: string[];
  bsc: string[];
  arbitrum: string[];
  polygon: string[];
  avalanche: string[];
}

export interface AlertConfig {
  telegramBotToken?: string;
  telegramChatId?: string;
  discordWebhookUrl?: string;
  genericWebhookUrl?: string;
  /** Write every alert to disk regardless of remote channels. */
  fileSink?: string;
}

/**
 * How often the full run fires (apps/worker/src/cadence.ts). The workflow's
 * cron is hourly; `cli.ts cadence` decides whether this hour is due.
 */
export interface CadenceConfig {
  /** `auto` follows measured activity; a level pins it. */
  mode: 'auto' | CadenceLevel;
}

export type CadenceLevel = 'base' | 'elevated' | 'peak';

/**
 * Outcome labelling and calibration (docs/calibration.md). A scored token is
 * looked up again `horizonHours` later; `cli.ts calibrate` fits the score's
 * components against those labels and only ever suggests.
 */
export interface OutcomesConfig {
  /** The labelling step at the end of a full run. Never on in a dry run. */
  enabled: boolean;
  horizonHours: number;
  /** DexScreener lookups per run, at 30 tokens a request. */
  maxPerRun: number;
  /** Below this many labels, or 30 in either class, calibration suggests nothing. */
  calibrationMinRows: number;
}

/**
 * Opt-in overrides for the score, as the raw JSON from the environment.
 * Parsed and validated in packages/alerts/src/scoring.ts (`resolveScoringOverrides`),
 * where `assertWeights` lives; an invalid value there falls back to the defaults.
 */
export interface ScoringConfig {
  /** SCORE_WEIGHTS: a JSON ScoreWeights object. */
  weights?: string;
  /** GENERATION_BONUS: a JSON array of 5 numbers, generation 0, 1, 2, 3, 4+. */
  generationBonus?: string;
}

export const ROUTINE_MODES = ['api-then-routine', 'api', 'routine', 'routine-then-api'] as const;
export type RoutineMode = (typeof ROUTINE_MODES)[number];
/** What an unset, blank or unrecognised RESEARCH_MODE means. */
export const DEFAULT_ROUTINE_MODE: RoutineMode = 'api-then-routine';

/**
 * Research through a Claude Code routine instead of API credits
 * (docs/research-routine.md). The full run sends the tokens it has no fresh
 * report for to the routine's API trigger; the routine researches them and
 * commits one file per token under `reportsDir`; the next run loads those
 * files. The launch lane's fast anchor check stays on the API either way.
 */
export interface RoutineConfig {
  /**
   * The effective mode. RESEARCH_MODE unset means `api-then-routine`, but a
   * deploy without the trigger URL and token resolves to `api`, so it behaves
   * exactly as before the routine existed.
   * `api`: the existing API research, routine off.
   * `api-then-routine` (the default): research inline on the API; the tokens
   * the API cannot do (cost ceiling reached, provider refused, research call
   * failed) go to the routine instead of scoring market-only.
   * `routine`: never pay for research; tokens without a file score market-only.
   * `routine-then-api`: API research only when the routine did not deliver:
   * its trigger failed, or `graceHours` passed with no file.
   */
  mode: RoutineMode;
  /** What RESEARCH_MODE asked for, before the missing-trigger downgrade; the pipeline logs the gap. */
  requestedMode?: RoutineMode;
  /** The routine's fire URL: https://api.anthropic.com/v1/claude_code/routines/<id>/fire */
  triggerUrl?: string;
  /** The routine's own bearer token (not an API key). */
  triggerToken?: string;
  /** Where the routine commits reports, relative to the working directory. */
  reportsDir: string;
  /** How long a dispatched token waits for its file before it is dispatched again or falls back. */
  graceHours: number;
}

export interface AppConfig {
  databaseUrl: string;
  databaseAuthToken?: string;
  anthropicApiKey?: string;
  /** Optional: enables `contractVerified`. Every other EVM read is keyless. */
  etherscanApiKey?: string;
  /**
   * Optional: Helius RPC, for `getTransactionsForAddress`. Used only by the
   * manual `wallets` backfill (docs/wallets.md), never by a scheduled run.
   */
  heliusApiKey?: string;
  /**
   * Optional: Alchemy, for Base early buyers in the manual `wallets` backfill
   * (docs/wallets.md). Never used by a scheduled run.
   */
  alchemyApiKey?: string;
  /**
   * WALLETS_MATCH: whether runs compare live tokens with the tracked-wallet
   * list and the brief shows the match. Off by default: the crossover found
   * mostly bots on a small, dormant sample (docs/wallets.md). The manual
   * `wallets` commands work either way.
   */
  walletsMatch?: boolean;
  /** Exa search: finds DexTools' trending pairs, and is the search tool for every non-Anthropic model. */
  exaApiKey?: string;
  pipeline: PipelineConfig;
  launches: LaunchConfig;
  social: SocialConfig;
  llm: LlmConfig;
  rpc: ChainRpcConfig;
  rpcCache: RpcCacheConfig;
  alerts: AlertConfig;
  cadence: CadenceConfig;
  outcomes: OutcomesConfig;
  scoring: ScoringConfig;
  routine: RoutineConfig;
  /** Root for fixtures, artifacts and the local sqlite file. */
  dataDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

/**
 * Cross-run cache of immutable chain reads (finalized log chunks), restored
 * between GitHub Actions runs. See `@provenance/core/cache`.
 */
export interface RpcCacheConfig {
  enabled: boolean;
  dir: string;
  maxAgeHours: number;
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** A RESEARCH_MODE value, or undefined when it is not one of the four. Strict: the CLI flag uses it. */
export function parseResearchMode(value: string | undefined): RoutineMode | undefined {
  const mode = value?.trim().toLowerCase();
  return (ROUTINE_MODES as readonly string[]).includes(mode ?? '') ? (mode as RoutineMode) : undefined;
}

/**
 * RESEARCH_MODE as requested: blank, unset or a typo lands on the default
 * rather than silently on api.
 */
function requestedRoutineMode(value: string | undefined): RoutineMode {
  return parseResearchMode(value) ?? DEFAULT_ROUTINE_MODE;
}

/** Routine modes need somewhere to send tokens; without the trigger the routine is off. */
export function effectiveRoutineMode(requested: RoutineMode, hasTrigger: boolean): RoutineMode {
  return hasTrigger ? requested : 'api';
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** Key and endpoint per LLM provider, from the environment. */
function llmProviders(env: Record<string, string | undefined>): LlmConfig['providers'] {
  return {
    anthropic: {
      apiKey: env.ANTHROPIC_API_KEY || undefined,
      baseUrl: env.ANTHROPIC_BASE_URL || undefined,
      workspaceId: env.ANTHROPIC_WORKSPACE_ID || undefined,
    },
    openai: { apiKey: env.OPENAI_API_KEY || undefined, baseUrl: env.OPENAI_BASE_URL || undefined },
    openrouter: { apiKey: env.OPENROUTER_API_KEY || undefined, baseUrl: env.OPENROUTER_BASE_URL || undefined },
    moonshot: {
      apiKey: env.MOONSHOT_API_KEY || env.KIMI_API_KEY || undefined,
      baseUrl: env.MOONSHOT_BASE_URL || undefined,
    },
    qwen: {
      apiKey: env.DASHSCOPE_API_KEY || env.QWEN_API_KEY || undefined,
      baseUrl: env.DASHSCOPE_BASE_URL || undefined,
    },
    deepseek: { apiKey: env.DEEPSEEK_API_KEY || undefined, baseUrl: env.DEEPSEEK_BASE_URL || undefined },
    'openai-compatible': {
      apiKey: env.OPENAI_COMPATIBLE_API_KEY || undefined,
      baseUrl: env.OPENAI_COMPATIBLE_BASE_URL || undefined,
    },
  };
}

/** `id=in/out,id2=in/out` -> price table. Malformed entries are skipped, not guessed. */
function pricing(value: string | undefined): LlmConfig['pricing'] {
  const out: LlmConfig['pricing'] = {};
  for (const entry of list(value)) {
    const match = /^(.+?)=([\d.]+)\/([\d.]+)$/.exec(entry);
    if (!match) continue;
    const input = Number(match[2]);
    const output = Number(match[3]);
    if (Number.isFinite(input) && Number.isFinite(output)) {
      out[(match[1] as string).trim()] = { inputPerMTok: input, outputPerMTok: output };
    }
  }
  return out;
}

/** Unknown names are dropped; a blank or fully unknown list means every platform. */
function socialPlatforms(value: string | undefined): SocialPlatform[] {
  const wanted = list(value).map((part) => part.toLowerCase());
  const known = SOCIAL_PLATFORMS.filter((platform) => wanted.includes(platform));
  return known.length > 0 ? known : [...SOCIAL_PLATFORMS];
}

const JWT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

/**
 * Turso tokens are JWTs, and a JWT has no whitespace, quotes or `=`. A secret
 * pasted as a whole `NAME= eyJ...` line, quoted, or wrapped across lines
 * carries characters that are illegal in the Authorization header libsql
 * builds from it, and so does a look-alike dash a rich-text paste put in place
 * of `-`. When the value holds exactly one JWT, that JWT is the token.
 */
export function extractJwt(value: string | undefined): string | undefined {
  if (!value) return value;
  // Rich-text editors and chat apps swap `-` for a Unicode dash and pad with
  // zero-width characters; NFKC plus the dash fold undoes both. A JWT is pure
  // ASCII, so nothing a real token contains is changed by this.
  const folded = value
    .normalize('NFKC')
    .replace(/[\u2010-\u2015\u2212\uFE63\uFF0D]/g, '-')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
  const found = folded.match(JWT) ?? folded.replace(/\s+/g, '').match(JWT);
  return found && found.length === 1 ? found[0] : value;
}

function list(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Every knob is an env var so the same build runs locally, in GitHub Actions and
 * on Vercel without code changes. Defaults are tuned to be conservative: a run
 * with no configuration does something sensible and cheap.
 */
export function loadConfig(raw: Record<string, string | undefined> = process.env): AppConfig {
  // A value pasted into a secrets form often brings a leading space or a
  // trailing newline. In a token that becomes an invalid Authorization header,
  // which fails far from the paste that caused it. No setting here means
  // anything by surrounding whitespace.
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(raw)) env[key] = value?.trim();
  const chains = list(env.PROVENANCE_CHAINS).map(normalizeChain);
  const providers = llmProviders(env);
  // Your own endpoints lead and the public ones follow, so a keyed node that
  // rate-limits or refuses a range (Alchemy's free eth_getLogs cap) still has
  // somewhere to fail over to. RPC_PUBLIC_FALLBACK=false keeps only your list.
  const publicFallback = bool(env.RPC_PUBLIC_FALLBACK, true);
  const rpcOr = (key: string, fallback: string[]): string[] => {
    const configured = list(env[key]);
    if (configured.length === 0) return fallback;
    if (!publicFallback) return configured;
    return [...new Set([...configured, ...fallback])];
  };

  return {
    databaseUrl: env.DATABASE_URL ?? 'file:./data/provenance.db',
    databaseAuthToken: extractJwt(env.DATABASE_AUTH_TOKEN),
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    etherscanApiKey: env.ETHERSCAN_API_KEY,
    heliusApiKey: env.HELIUS_API_KEY || undefined,
    alchemyApiKey: env.ALCHEMY_API_KEY?.trim() || undefined,
    walletsMatch: bool(env.WALLETS_MATCH, false),
    exaApiKey: env.EXA_API_KEY || undefined,
    dataDir: env.PROVENANCE_DATA_DIR ?? './data',
    logLevel: (env.LOG_LEVEL as AppConfig['logLevel']) ?? 'info',
    pipeline: {
      chains,
      sources: [
        {
          id: 'dextools',
          enabled: bool(env.SOURCE_DEXTOOLS, true),
          limit: num(env.SOURCE_DEXTOOLS_LIMIT, 30),
          rateLimitMs: num(env.SOURCE_DEXTOOLS_RATE_MS, 2500),
        },
        {
          id: 'dexscreener',
          enabled: bool(env.SOURCE_DEXSCREENER, true),
          limit: num(env.SOURCE_DEXSCREENER_LIMIT, 30),
          rateLimitMs: num(env.SOURCE_DEXSCREENER_RATE_MS, 1200),
        },
        {
          id: 'geckoterminal',
          enabled: bool(env.SOURCE_GECKOTERMINAL, true),
          limit: num(env.SOURCE_GECKOTERMINAL_LIMIT, 30),
          rateLimitMs: num(env.SOURCE_GECKOTERMINAL_RATE_MS, 2200),
        },
        {
          id: 'launches',
          enabled: bool(env.LAUNCHES_ENABLED, true),
          limit: num(env.LAUNCHES_MAX_CANDIDATES, 300),
          rateLimitMs: num(env.LAUNCHES_RATE_MS, 250),
        },
      ],
      maxTokensPerRun: num(env.MAX_TOKENS_PER_RUN, 15),
      minLiquidityUsd: num(env.MIN_LIQUIDITY_USD, 25_000),
      minVolume24hUsd: num(env.MIN_VOLUME_24H_USD, 100_000),
      minPoolAgeHours: num(env.MIN_POOL_AGE_HOURS, 2),
      maxMarketCapUsd: num(env.MAX_MARKET_CAP_USD, 30_000_000),
      // Capped below 1: at 1 the liquidity and volume floors would vanish entirely.
      fuzzyTolerance: Math.min(0.9, Math.max(0, num(env.FUZZY_TOLERANCE, 0.4))),
      triageMaxTokens: Math.max(0, Math.trunc(num(env.TRIAGE_MAX_TOKENS, 20))),
      triageCooldownHours: Math.max(0, num(env.TRIAGE_COOLDOWN_HOURS, 2)),
      reanalyseAfterHours: num(env.REANALYSE_AFTER_HOURS, 72),
      alertScoreThreshold: num(env.ALERT_SCORE_THRESHOLD, 70),
      dryRun: bool(env.DRY_RUN, false),
      useFixtures: bool(env.USE_FIXTURES, false),
    },
    llm: {
      ...((): RoleModels & RoleFallbacks => {
        // Claude by default when an Anthropic key is set, each role falling
        // back to its Kimi (or explicit non-Anthropic LLM_*) model if Anthropic
        // fails mid-run. LLM_ANTHROPIC_FIRST=false, or no Anthropic key, runs
        // the configured models directly with no fallback.
        const configured = {
          model: env.LLM_MODEL || DEFAULT_ROLE_MODELS.model,
          extractModel: env.LLM_EXTRACT_MODEL || DEFAULT_ROLE_MODELS.extractModel,
          triageModel: env.LLM_TRIAGE_MODEL || DEFAULT_ROLE_MODELS.triageModel,
        };
        if (!env.ANTHROPIC_API_KEY || !bool(env.LLM_ANTHROPIC_FIRST, true)) return configured;
        return anthropicFirst(configured, (spec) => Boolean(providers[parseModelSpec(spec).provider].apiKey));
      })(),
      ...((): { searchModel?: string } => {
        const explicit = env.LLM_SEARCH_MODEL?.trim();
        if (explicit) return { searchModel: explicit };
        const anthropicFirstOn = env.ANTHROPIC_API_KEY && bool(env.LLM_ANTHROPIC_FIRST, true);
        return anthropicFirstOn ? { searchModel: ANTHROPIC_SEARCH_MODEL } : {};
      })(),
      providers,
      pricing: pricing(env.LLM_PRICING),
      maxOutputTokens: num(env.LLM_MAX_OUTPUT_TOKENS, 4096),
      maxCostUsdPerRun: num(env.LLM_MAX_COST_USD_PER_RUN, 15),
      maxCostUsdPerDay: num(env.LLM_MAX_COST_USD_PER_DAY, 0),
      temperature: num(env.LLM_TEMPERATURE, 0.2),
      maxWebSearches: num(env.LLM_MAX_WEB_SEARCHES, 8),
      searchBackend: env.LLM_SEARCH_BACKEND?.trim().toLowerCase() === 'native' ? 'native' : 'exa',
    },
    launches: {
      enabled: bool(env.LAUNCHES_ENABLED, true),
      lookbackHours: num(env.LAUNCHES_LOOKBACK_HOURS, 6),
      maxCandidates: num(env.LAUNCHES_MAX_CANDIDATES, 300),
      maxAgeHours: num(env.LAUNCHES_MAX_AGE_HOURS, 48),
      maxCatalogPerRun: num(env.LAUNCHES_MAX_CATALOG_PER_RUN, 8),
      minLiquidityUsd: num(env.LAUNCHES_MIN_LIQUIDITY_USD, 40_000),
      minHolderCount: num(env.LAUNCHES_MIN_HOLDERS, 50),
      maxTop10Pct: num(env.LAUNCHES_MAX_TOP10_PCT, 40),
      maxSnipedPct: num(env.LAUNCHES_MAX_SNIPED_PCT, 20),
      maxClusteredPct: num(env.LAUNCHES_MAX_CLUSTERED_PCT, 15),
      requireLpSecured: bool(env.LAUNCHES_REQUIRE_LP_SECURED, true),
      minLpSecuredPct: num(env.LAUNCHES_MIN_LP_SECURED_PCT, 90),
      dormantAfterHours: num(env.LAUNCHES_DORMANT_AFTER_HOURS, 168),
      maxAnchorSearches: num(env.LAUNCHES_MAX_ANCHOR_SEARCHES, 3),
      researchAnchored: bool(env.LAUNCHES_RESEARCH_ANCHORED, true),
    },
    social: {
      elfaApiKey: env.ELFA_API_KEY || undefined,
      minIntervalHours: num(env.ELFA_MIN_INTERVAL_HOURS, 2),
      minMentions: num(env.ELFA_MIN_MENTIONS, 5),
      pageSize: num(env.ELFA_PAGE_SIZE, 50),
      platforms: socialPlatforms(env.ELFA_PLATFORMS),
      rateLimitMs: num(env.ELFA_RATE_MS, 1100),
    },
    rpc: {
      // Public, keyless, tried in order after any configured endpoint. Ordered
      // by what serves eth_getLogs over a 9k-block range (probed 2026-10-23):
      // publicnode, MEV Blocker, Flashbots and Tenderly do; 1rpc, drpc's free
      // tier, Blast and Nodies cap it at 10-10k blocks or refuse, so they sit
      // last, where the per-method cooldown in the clients skips them for
      // logs but keeps them for eth_call. Alchemy's free tier caps logs at 10
      // blocks, so a keyed RPC_ETHEREUM on it still fails over here.
      // Solana has no keyless node that serves getProgramAccounts or
      // getTokenLargestAccounts reliably; a free-tier key in RPC_SOLANA is
      // the fix. drpc's free plan does not serve Solana at all.
      solana: rpcOr('RPC_SOLANA', ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com']),
      ethereum: rpcOr('RPC_ETHEREUM', [
        'https://ethereum-rpc.publicnode.com',
        'https://rpc.mevblocker.io',
        'https://rpc.flashbots.net',
        'https://gateway.tenderly.co/public/mainnet',
        'https://eth.drpc.org',
        'https://1rpc.io/eth',
      ]),
      // Tenderly's public Base gateway caps logs at 1k blocks; the launch walk
      // halves its chunk on a refusal, so it still gets there.
      base: rpcOr('RPC_BASE', [
        'https://base-rpc.publicnode.com',
        'https://mainnet.base.org',
        'https://gateway.tenderly.co/public/base',
      ]),
      bsc: rpcOr('RPC_BSC', ['https://bsc-dataseed.binance.org', 'https://bsc-rpc.publicnode.com']),
      arbitrum: rpcOr('RPC_ARBITRUM', ['https://arb1.arbitrum.io/rpc']),
      polygon: rpcOr('RPC_POLYGON', ['https://polygon-rpc.com']),
      avalanche: rpcOr('RPC_AVALANCHE', ['https://api.avax.network/ext/bc/C/rpc']),
    },
    rpcCache: {
      // Ignored in fixture mode (see the analysers), which replays recordings.
      enabled: bool(env.RPC_CACHE, true),
      dir: env.RPC_CACHE_DIR || `${env.PROVENANCE_DATA_DIR ?? './data'}/rpc-cache`,
      maxAgeHours: num(env.RPC_CACHE_MAX_AGE_HOURS, 168),
    },
    alerts: {
      telegramBotToken: env.TELEGRAM_BOT_TOKEN,
      telegramChatId: env.TELEGRAM_CHAT_ID,
      discordWebhookUrl: env.DISCORD_WEBHOOK_URL,
      genericWebhookUrl: env.ALERT_WEBHOOK_URL,
      fileSink: env.ALERT_FILE_SINK,
    },
    cadence: { mode: cadenceMode(env.CADENCE_MODE) },
    outcomes: {
      enabled: bool(env.OUTCOMES_ENABLED, true),
      horizonHours: num(env.OUTCOME_HORIZON_HOURS, 72),
      maxPerRun: num(env.OUTCOME_MAX_PER_RUN, 90),
      calibrationMinRows: num(env.CALIBRATION_MIN_ROWS, 200),
    },
    routine: {
      mode: effectiveRoutineMode(requestedRoutineMode(env.RESEARCH_MODE), Boolean(env.ROUTINE_TRIGGER_URL && env.ROUTINE_TRIGGER_TOKEN)),
      requestedMode: requestedRoutineMode(env.RESEARCH_MODE),
      triggerUrl: env.ROUTINE_TRIGGER_URL || undefined,
      triggerToken: env.ROUTINE_TRIGGER_TOKEN || undefined,
      reportsDir: env.ROUTINE_REPORTS_DIR || 'research/reports',
      graceHours: num(env.ROUTINE_GRACE_HOURS, 6),
    },
    scoring: {
      weights: env.SCORE_WEIGHTS || undefined,
      generationBonus: env.GENERATION_BONUS || undefined,
    },
  };
}

function cadenceMode(value: string | undefined): CadenceConfig['mode'] {
  const mode = value?.trim().toLowerCase();
  // Hourly unless told otherwise: narratives move within the hour, and the
  // per-run ceiling plus the routine overflow bound what an hourly run spends.
  return mode === 'base' || mode === 'elevated' || mode === 'auto' ? mode : 'peak';
}
