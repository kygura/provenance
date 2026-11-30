/**
 * `cli.ts research --token chain:address`: one token, on demand.
 *
 * Fetches a fresh snapshot of the token from DexScreener, runs the chain
 * analysis, researches it according to the research mode, and saves snapshot,
 * report, score and alerts under a `manual` run (not a full run: the cadence
 * gate, outcome labelling and the brief all ignore it). Unlike the scheduled
 * runs it does not reuse a recent report or wait out a grace window: asking for
 * a token is asking for a fresh read. The modes:
 *
 *   api               research inline; if that fails the token stays market-only
 *   api-then-routine  inline; when the API cannot (budget, provider, failed
 *                     call) the token goes to the routine
 *   routine           fire the routine with this one token; never pay for the API
 *   routine-then-api  fire the routine; research inline only if the trigger failed
 *
 * A routine's report lands in `research/reports/`, and the ingest workflow
 * puts it in the database when it is pushed.
 */
import {
  type AppConfig,
  type ChainAnalysis,
  type Logger,
  type ProvenanceReport,
  type ProvenanceScore,
  type RunRecord,
  type RunStats,
  type RunStatus,
  type TokenSnapshot,
  nowIso,
  parseTokenId,
  runId as newRunId,
} from '@provenance/core';
import { buildDexScreenerEntries, parseDexScreenerPairs } from '@provenance/sources';
import type { PipelineDeps } from './deps';
import { deliverAndSaveAlerts } from './ingest';
import { type LlmBudget, llmFailed, spend } from './launch-lane';
import { type PairFetcher } from './outcomes';
import { dailySpend } from './pipeline';
import { ROUTINE_SOURCE, emptyRoutineStats, overflowToRoutine, type RoutineBatch } from './routine';

/**
 * A snapshot of one token from DexScreener's token lookup, shaped like a
 * discovery result (source `manual`, so it is not mistaken for a trending
 * sighting). Description and socials a stored snapshot already has are kept
 * when the lookup has none.
 */
export async function fetchSnapshot(
  deps: Pick<PipelineDeps, 'mergeToSnapshots'>,
  fetchPairs: PairFetcher,
  tokenId: string,
  stored: TokenSnapshot | null,
  now: Date = new Date(),
): Promise<TokenSnapshot> {
  const { chain, address } = parseTokenId(tokenId);
  const rows = parseDexScreenerPairs(await fetchPairs([address]), now).filter(
    (row) => row.chain === chain && row.tokenAddress.toLowerCase() === address.toLowerCase(),
  );
  if (rows.length === 0) throw new Error(`DexScreener has no pair for ${tokenId}`);
  const entries = buildDexScreenerEntries(
    [{ chain, tokenAddress: address, rank: 1, socials: {} }],
    rows,
    now.toISOString(),
  ).map((entry) => ({ ...entry, source: 'manual' as const }));
  const snapshot = deps.mergeToSnapshots(entries).find((s) => s.tokenId === tokenId);
  if (!snapshot) throw new Error(`could not build a snapshot for ${tokenId}`);
  if (!stored) return snapshot;
  const description = snapshot.description ?? stored.description;
  const imageUrl = snapshot.imageUrl ?? stored.imageUrl;
  return {
    ...snapshot,
    socials: { ...stored.socials, ...snapshot.socials },
    ...(description !== undefined ? { description } : {}),
    ...(imageUrl !== undefined ? { imageUrl } : {}),
  };
}

export interface ResearchOneOptions {
  tokenId: string;
  fetchPairs: PairFetcher;
  /** `--no-llm`: snapshot, chain and score only; nothing is researched or fired. */
  skipLlm?: boolean;
  runId?: string;
  now?: Date;
}

export type ResearchOneOutcome = 'researched' | 'dispatched' | 'market-only' | 'failed';

export interface ResearchOneResult {
  record: RunRecord;
  outcome: ResearchOneOutcome;
  score?: ProvenanceScore;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runResearchOne(
  app: AppConfig,
  logger: Logger,
  deps: PipelineDeps,
  options: ResearchOneOptions,
): Promise<ResearchOneResult> {
  const log = logger.child('research');
  const now = options.now ?? new Date();
  const startedMs = Date.now();
  const { tokenId } = options;
  const id = options.runId ?? newRunId(now);
  const sourceErrors: { source: string; error: string }[] = [];

  const store = deps.createStore(app);
  try {
    await store.migrate();
    const stored = await store.latestSnapshot(tokenId).catch(() => null);
    // Before the run row: a token DexScreener does not know leaves nothing behind.
    const snapshot = await fetchSnapshot(deps, options.fetchPairs, tokenId, stored, now);

    // The same ceilings as a scheduled run: per run, shrunk by what the last
    // 24 h left under the daily one.
    const perDay = app.llm.maxCostUsdPerDay;
    let limit = app.llm.maxCostUsdPerRun;
    if (perDay > 0 && !options.skipLlm) {
      try {
        limit = Math.min(limit, Math.max(0, perDay - dailySpend(await store.listRuns(200), id, Date.now())));
      } catch (error) {
        log.warn('could not read the last 24 h of spend; per-run ceiling only', { error: errorMessage(error) });
      }
    }
    const budget: LlmBudget = { spent: 0, limit, exhausted: limit <= 0 };

    const startedAt = (await store.startRun(id)).startedAt;
    const mode = app.routine.mode;
    const routineOn =
      mode !== 'api' && deps.routineToken !== undefined && deps.routinePayloadText !== undefined && deps.fireRoutine !== undefined;
    const routineStats = routineOn ? emptyRoutineStats() : undefined;
    const batch: RoutineBatch | undefined = routineStats
      ? { stats: routineStats, toDispatch: [], dispatches: new Map() }
      : undefined;
    const stats: RunStats = {
      discovered: 0,
      afterFilter: 0,
      analysed: 0,
      reused: 0,
      alertsFired: 0,
      llmCostUsd: 0,
      sourceErrors,
      lane: 'manual',
      ...(routineStats ? { routine: routineStats } : {}),
    };

    let status: RunStatus = 'failed';
    let fatal: string | undefined;
    let outcome: ResearchOneOutcome = 'failed';
    let score: ProvenanceScore | undefined;
    try {
      await store.saveSnapshot(id, snapshot);
      let chain: ChainAnalysis | undefined;
      try {
        chain = await deps.analyzeToken(snapshot, { app, logger: log.child('chain') });
        await store.saveChainAnalysis(id, chain);
      } catch (error) {
        log.warn('chain analysis failed', { error: errorMessage(error) });
      }

      let provenance: ProvenanceReport | undefined;
      let researcher: ReturnType<PipelineDeps['createResearcher']> | undefined;

      /** Inline on the API. 'ok' saved a report; 'unavailable' means it could not be asked (budget, no provider); 'failed' means the call failed. */
      const tryApi = async (): Promise<'ok' | 'unavailable' | 'failed'> => {
        if (budget.exhausted) {
          log.warn('llm budget exhausted; the API cannot research this token');
          return 'unavailable';
        }
        const researchCtx = {
          app,
          logger: log.child('evidence'),
          cacheGet: (key: string) => store.getCachedEvidence(key, app.pipeline.reanalyseAfterHours),
          cachePut: (key: string, url: string, content: string) => store.putCachedEvidence(key, url, content),
        };
        try {
          researcher ??= deps.createResearcher(app, logger);
        } catch (error) {
          sourceErrors.push({ source: 'research', error: errorMessage(error) });
          log.error('researcher unavailable', { error: errorMessage(error) });
          return 'unavailable';
        }
        const evidence = await deps.collectEvidence(snapshot, researchCtx);
        const report = await researcher.research(snapshot, chain, evidence, researchCtx);
        spend(budget, report.usage?.costUsd ?? 0, sourceErrors, log);
        stats.llmCostUsd = Number(budget.spent.toFixed(6));
        const failed = report.anchor?.failed;
        if (failed !== undefined) {
          log.warn('research failed; not saved', { error: failed });
          llmFailed(budget, `research:${tokenId}`, failed, sourceErrors, log);
          return 'failed';
        }
        await store.saveProvenance(id, report);
        provenance = report;
        return 'ok';
      };

      /** One trigger for this one token. True when the routine accepted it. */
      const tryRoutine = async (): Promise<boolean> => {
        if (!routineStats || !deps.routineToken || !deps.routinePayloadText || !deps.fireRoutine) return false;
        if (app.pipeline.dryRun) {
          log.info('routine dispatch skipped: dry run');
          return false;
        }
        const payload = deps.routinePayloadText({
          batchId: `${id}-routine`,
          runId: id,
          fileVersion: 1,
          reportsDir: app.routine.reportsDir,
          tokens: [deps.routineToken(snapshot, chain)],
        });
        const fired = await deps.fireRoutine(app.routine, payload.text);
        routineStats.dispatched = payload.sent;
        routineStats.dispatchOk = fired.ok;
        if (fired.sessionUrl) routineStats.sessionUrl = fired.sessionUrl;
        if (fired.ok) log.info('routine dispatched', { session: fired.sessionUrl });
        else {
          sourceErrors.push({ source: ROUTINE_SOURCE, error: `trigger failed: ${fired.error ?? 'unknown'}` });
          log.error('routine trigger failed', { error: fired.error, status: fired.status });
        }
        return fired.ok && payload.sent.length > 0;
      };

      let dispatched = false;
      if (options.skipLlm) {
        log.info('llm disabled; market-only score');
      } else if (mode === 'routine' && routineOn) {
        dispatched = await tryRoutine();
      } else if (mode === 'routine-then-api' && routineOn) {
        dispatched = await tryRoutine();
        if (!dispatched) await tryApi();
      } else {
        // api, and api-then-routine (api only when the routine is not set up).
        const result = await tryApi();
        if (result !== 'ok' && overflowToRoutine(batch, app.routine, () => deps.routineToken?.(snapshot, chain))) {
          log.info('API cannot research it; sending to the routine', { reason: result });
          dispatched = await tryRoutine();
        }
      }

      score = deps.scoreToken({ snapshot, chain, provenance }, app.scoring);
      const history = await store.scoreHistory(tokenId).catch(() => []);
      await store.saveScore(id, score);
      const alerts = deps.createAlerts(
        id,
        { snapshot, chain, provenance, score, config: app, history },
        deps.defaultRules,
      );
      stats.alertsFired = alerts.length;
      stats.analysed = 1;
      await deliverAndSaveAlerts(alerts, { app, deps, store, log, errors: sourceErrors });

      outcome = provenance ? 'researched' : dispatched ? 'dispatched' : options.skipLlm ? 'market-only' : 'failed';
      status = outcome === 'failed' ? 'failed' : sourceErrors.length > 0 ? 'partial' : 'ok';
    } catch (error) {
      fatal = errorMessage(error);
      sourceErrors.push({ source: `token:${tokenId}`, error: fatal });
      log.error('research failed', { error: fatal });
    } finally {
      stats.durationMs = Date.now() - startedMs;
      await store
        .finishRun(id, status, stats, fatal)
        .catch((error) => log.error('failed to finish run', { error: errorMessage(error) }));
    }
    const record: RunRecord = { id, startedAt, finishedAt: nowIso(), status, stats };
    if (fatal) record.error = fatal;
    return { record, outcome, ...(score ? { score } : {}) };
  } finally {
    await store.close().catch(() => undefined);
  }
}
