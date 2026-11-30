/**
 * The worker's seam against the five sibling packages.
 *
 * Everything the pipeline needs from `@provenance/{sources,chain,research,store,alerts}`
 * is declared here as a plain structural bundle over `@provenance/core` types. Two
 * reasons, both deliberate:
 *
 *  1. `runPipeline` takes this bundle as an argument, so the orchestration logic can
 *     be tested with stubs without a database, a browser or an API key.
 *  2. The real modules are pulled in through a *dynamic* import with a non-literal
 *     specifier, so the worker compiles and its tests run even while the packages
 *     behind those specifiers are still being written.
 */
import type {
  Alert,
  AlertChannelSink,
  AlertRule,
  AlertRuleInput,
  AnalyzerContext,
  AppConfig,
  ChainAnalysis,
  DeliveryResult,
  EvidenceItem,
  LaunchConfig,
  LaunchGateResult,
  Logger,
  PipelineConfig,
  ProvenanceReport,
  ProvenanceResearcher,
  ProvenanceScore,
  ProvenanceStore,
  AnchorChecker,
  ResearchContext,
  ScoringConfig,
  ScoringInput,
  SocialFetchResult,
  TokenSnapshot,
  TrendingEntry,
  WatchEntry,
} from '@provenance/core';
import { createLogger } from '@provenance/core';
import type { RoutineConfig } from '@provenance/core';
import type {
  FireResult,
  RoutineLoad,
  RoutinePayload,
  RoutineToken,
  TriageCandidate,
  TriageResult,
} from '@provenance/research';
import { createPairFetcher, type PairFetcher } from './outcomes';

export interface DiscoveryResult {
  entries: TrendingEntry[];
  errors: { source: string; error: string }[];
}

export interface FilterResult {
  kept: TokenSnapshot[];
  dropped: { tokenId: string; reason: string }[];
  /** Missed only liquidity, volume or the market-cap hard drop, within the fuzzy band. Absent = none. */
  nearMiss?: { snapshot: TokenSnapshot; reasons: string[] }[];
}

/** Everything the worker borrows from its sibling packages, in one injectable object. */
export interface PipelineDeps {
  // @provenance/sources
  discoverTrending(app: AppConfig, logger: Logger): Promise<DiscoveryResult>;
  mergeToSnapshots(entries: TrendingEntry[]): TokenSnapshot[];
  filterSnapshots(snapshots: TokenSnapshot[], pipeline: PipelineConfig): FilterResult;
  triageOrder(snapshots: TokenSnapshot[]): TokenSnapshot[];
  /** Launch-only snapshots go to the launch lane; everything else is trending. */
  splitLanes(snapshots: TokenSnapshot[]): { trending: TokenSnapshot[]; launches: TokenSnapshot[] };
  /** Crypto-social trending feeds. Never throws; the caller decides when to call. */
  fetchSocialTrending(app: AppConfig, logger: Logger): Promise<SocialFetchResult>;

  // @provenance/chain
  analyzeToken(snapshot: TokenSnapshot, ctx: AnalyzerContext): Promise<ChainAnalysis>;

  // @provenance/research
  collectEvidence(snapshot: TokenSnapshot, ctx: ResearchContext): Promise<EvidenceItem[]>;
  createResearcher(app: AppConfig, logger: Logger): ProvenanceResearcher;
  createAnchorChecker(app: AppConfig, logger: Logger): AnchorChecker;
  promptVersion: string;
  /**
   * Research routine (docs/research-routine.md). Optional: a harness without
   * them treats RESEARCH_MODE as api.
   */
  loadRoutineReport?(dir: string, snapshot: TokenSnapshot, options: { maxAgeHours: number }): RoutineLoad;
  /** `cli.ts ingest`: the same validation, on file text the caller already read. */
  parseRoutineReport?(text: string, snapshot: TokenSnapshot, options: { maxAgeHours: number; now?: Date }): RoutineLoad;
  routineToken?(snapshot: TokenSnapshot, chain: ChainAnalysis | undefined): RoutineToken;
  routinePayloadText?(payload: RoutinePayload): { text: string; sent: string[]; dropped: string[] };
  fireRoutine?(config: RoutineConfig, text: string): Promise<FireResult>;
  /**
   * Narrative triage of near-miss tokens (docs/fuzzy-filter.md): one batched
   * call. Optional: a harness without it drops every near-miss.
   */
  triageNearMisses?(app: AppConfig, logger: Logger, candidates: readonly TriageCandidate[]): Promise<TriageResult>;

  // @provenance/store
  createStore(app: AppConfig): ProvenanceStore;
  seedDemoData(store: ProvenanceStore): Promise<void>;

  /**
   * DexScreener lookups for the outcome step (outcomes.ts). Optional: a
   * harness that does not provide it never labels, so tests stay offline.
   */
  createPairFetcher?(app: AppConfig, logger: Logger): PairFetcher;

  // @provenance/alerts
  /** `scoring` is `app.scoring`: the opt-in SCORE_WEIGHTS / GENERATION_BONUS overrides. */
  scoreToken(input: ScoringInput, scoring?: ScoringConfig): ProvenanceScore;
  defaultRules: AlertRule[];
  createAlerts(runId: string, input: AlertRuleInput, rules?: AlertRule[]): Alert[];
  gateLaunchMarket(snapshot: TokenSnapshot, config: LaunchConfig): LaunchGateResult;
  gateLaunchChain(chain: ChainAnalysis | undefined, config: LaunchConfig): LaunchGateResult;
  launchAnchoredAlert(
    runId: string,
    entry: WatchEntry,
    snapshot: TokenSnapshot,
    chain: ChainAnalysis | undefined,
    report?: ProvenanceReport,
  ): Alert;
  launchExpressedAlert(runId: string, entry: WatchEntry, snapshot: TokenSnapshot): Alert;
  createSinks(app: AppConfig, logger: Logger): AlertChannelSink[];
  dispatchAlerts(
    alerts: Alert[],
    sinks: AlertChannelSink[],
    logger: Logger,
  ): Promise<Map<string, DeliveryResult[]>>;
}

/** Re-exported for the CLI, which hands reports around without importing the packages. */
export type { ProvenanceReport };

/**
 * Non-literal specifier on purpose: TypeScript does not try to resolve it, so a
 * sibling package that is mid-rewrite cannot break `bun test apps/worker` or add
 * an error to this file. Bun resolves it at runtime through the workspace links.
 */
async function loadModule<T>(specifier: string): Promise<T> {
  const mod: unknown = await import(specifier);
  return mod as T;
}

type SourcesModule = Pick<
  PipelineDeps,
  'discoverTrending' | 'mergeToSnapshots' | 'filterSnapshots' | 'triageOrder' | 'splitLanes' | 'fetchSocialTrending'
>;
type ChainModule = Pick<PipelineDeps, 'analyzeToken'>;
type ResearchModule = Pick<
  PipelineDeps,
  | 'collectEvidence'
  | 'createResearcher'
  | 'createAnchorChecker'
  | 'loadRoutineReport'
  | 'parseRoutineReport'
  | 'routineToken'
  | 'routinePayloadText'
  | 'fireRoutine'
  | 'triageNearMisses'
> & {
  PROMPT_VERSION?: string;
};
type StoreModule = Pick<PipelineDeps, 'createStore' | 'seedDemoData'>;
type AlertsModule = Pick<
  PipelineDeps,
  | 'defaultRules'
  | 'createAlerts'
  | 'createSinks'
  | 'dispatchAlerts'
  | 'gateLaunchMarket'
  | 'gateLaunchChain'
  | 'launchAnchoredAlert'
  | 'launchExpressedAlert'
> & {
  scoreToken(input: ScoringInput, options?: object): ProvenanceScore;
  resolveScoringOverrides(config: ScoringConfig | undefined): { options: object; warnings: string[] };
};

/**
 * Overrides are resolved once per config object, not per token: the warning
 * for an invalid SCORE_WEIGHTS is printed once, and a run scores every token
 * with the same weights.
 */
function configuredScorer(alerts: AlertsModule): PipelineDeps['scoreToken'] {
  let seen: ScoringConfig | undefined;
  let options: object = {};
  return (input, scoring) => {
    if (scoring !== seen) {
      seen = scoring;
      const resolved = alerts.resolveScoringOverrides(scoring);
      for (const warning of resolved.warnings) createLogger('warn', 'scoring').warn(warning);
      options = resolved.options;
    }
    return alerts.scoreToken(input, options);
  };
}

let cached: PipelineDeps | undefined;

/** Loads the real implementations. Memoised: the CLI may ask more than once. */
export async function loadRuntimeDeps(): Promise<PipelineDeps> {
  if (cached) return cached;

  const [sources, chain, research, store, alerts] = await Promise.all([
    loadModule<SourcesModule>('@provenance/sources'),
    loadModule<ChainModule>('@provenance/chain'),
    loadModule<ResearchModule>('@provenance/research'),
    loadModule<StoreModule>('@provenance/store'),
    loadModule<AlertsModule>('@provenance/alerts'),
  ]);

  cached = {
    discoverTrending: sources.discoverTrending,
    mergeToSnapshots: sources.mergeToSnapshots,
    filterSnapshots: sources.filterSnapshots,
    triageOrder: sources.triageOrder,
    splitLanes: sources.splitLanes,
    fetchSocialTrending: sources.fetchSocialTrending,
    analyzeToken: chain.analyzeToken,
    collectEvidence: research.collectEvidence,
    createResearcher: research.createResearcher,
    createAnchorChecker: research.createAnchorChecker,
    promptVersion: research.PROMPT_VERSION ?? 'unknown',
    loadRoutineReport: research.loadRoutineReport,
    parseRoutineReport: research.parseRoutineReport,
    routineToken: research.routineToken,
    routinePayloadText: research.routinePayloadText,
    fireRoutine: research.fireRoutine,
    triageNearMisses: research.triageNearMisses,
    createStore: store.createStore,
    seedDemoData: store.seedDemoData,
    createPairFetcher,
    scoreToken: configuredScorer(alerts),
    defaultRules: alerts.defaultRules,
    createAlerts: alerts.createAlerts,
    createSinks: alerts.createSinks,
    dispatchAlerts: alerts.dispatchAlerts,
    gateLaunchMarket: alerts.gateLaunchMarket,
    gateLaunchChain: alerts.gateLaunchChain,
    launchAnchoredAlert: alerts.launchAnchoredAlert,
    launchExpressedAlert: alerts.launchExpressedAlert,
  };
  return cached;
}
