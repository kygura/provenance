/**
 * The seven-stage run described in SPEC.md, plus the launch lane merged in
 * from dexscanner (see launch-lane.ts), and the only place the stages are
 * wired together. Everything it touches arrives through `PipelineDeps`, so the
 * orchestration can be exercised without a database, a browser or an API key.
 *
 * Two invariants drive most of the shape of this file:
 *   - one token's failure must never take the run with it, so every per-token
 *     step is caught and recorded;
 *   - a crash mid-run must leave the database readable, so rows are written as
 *     they are produced and `finishRun` happens in a `finally`.
 */
import {
  type Alert,
  type AlertChannelSink,
  CHAIN_PRIORITY,
  deferAboveSoftCap,
  type AlertRuleInput,
  type AnalyzerContext,
  type AppConfig,
  type ChainAnalysis,
  type DeliveryResult,
  type FuzzyStats,
  type Logger,
  type ProvenanceReport,
  type ProvenanceResearcher,
  type ProvenanceScore,
  type ProvenanceStore,
  type ResearchContext,
  type RunRecord,
  type RunStats,
  type RunStatus,
  type TokenSnapshot,
  hoursBetween,
  mapLimit,
  runId as newRunId,
  selectByChain,
  nowIso,
} from '@provenance/core';
import { type PipelineDeps, loadRuntimeDeps } from './deps';
import type { RoutineToken } from '@provenance/research';
import { applySmartMoney, loadTrackedIndex } from './smart-money';
import {
  BUDGET_SOURCE,
  type LlmBudget,
  emptyLaunchStats,
  llmFailed,
  reconcileWatchlist,
  runLaunchLane,
  spend,
  sweepDormant,
} from './launch-lane';
import { OUTCOMES_SOURCE, collectOutcomes } from './outcomes';
import {
  ROUTINE_SOURCE,
  type DispatchRecord,
  type RoutineBatch,
  emptyRoutineStats,
  lastDispatches,
  overflowToRoutine,
  routineAction,
} from './routine';
import { collectSocial, emptySocialStats, isSocialSource, reconcileSocial } from './social';

export interface RunOptions {
  /** `--no-llm`: run discovery, chain analysis and scoring, skip the model. */
  skipLlm?: boolean;
  /**
   * Public RPCs and scraped sites punish parallelism, and the LLM step is the
   * expensive one anyway. Three is the ceiling; two is the polite default.
   */
  concurrency?: number;
  /** Injected in tests so run ids are predictable. */
  runId?: string;
  /** Recorded in the run's stats so the cadence gate can tell the lanes apart. */
  lane?: 'full' | 'launches';
}

/** Re-exported: callers and tests already import it from here. */
export { BUDGET_SOURCE };

type TokenStatus = 'analysed' | 'reused' | 'failed';

interface TokenOutcome {
  tokenId: string;
  status: TokenStatus;
  error?: string;
  alerts: Alert[];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Remote channels stay silent in a dry run; local ones still show their work. */
export function selectSinks(sinks: AlertChannelSink[], dryRun: boolean): AlertChannelSink[] {
  return sinks.filter(
    (sink) => sink.enabled && (!dryRun || sink.channel === 'console' || sink.channel === 'file'),
  );
}

export async function runPipeline(
  app: AppConfig,
  logger: Logger,
  deps?: PipelineDeps,
  options: RunOptions = {},
): Promise<RunRecord> {
  const resolved = deps ?? (await loadRuntimeDeps());
  const log = logger.child('pipeline');
  const startedMs = Date.now();
  const id = options.runId ?? newRunId();
  const concurrency = Math.max(1, Math.min(3, options.concurrency ?? 2));

  const stats: RunStats = {
    discovered: 0,
    afterFilter: 0,
    analysed: 0,
    reused: 0,
    alertsFired: 0,
    llmCostUsd: 0,
    sourceErrors: [],
    lane: options.lane ?? 'full',
    launches: emptyLaunchStats(),
    social: emptySocialStats(),
  };
  const launchStats = stats.launches ?? emptyLaunchStats();

  const store: ProvenanceStore = resolved.createStore(app);
  let startedAt = nowIso();
  try {
    // Idempotent, and it means a fresh checkout can `run` without `migrate` first.
    await store.migrate();
    startedAt = (await store.startRun(id)).startedAt;
  } catch (error) {
    await store.close().catch(() => undefined);
    throw error;
  }

  let fatal: string | undefined;
  let status: RunStatus = 'failed';
  let selected: TokenSnapshot[] = [];
  let outcomes: TokenOutcome[] = [];

  try {
    // ---- Stage 2: discover, merge, filter, triage, cap -----------------------
    const discovery = await resolved.discoverTrending(app, log);
    stats.sourceErrors.push(...discovery.errors);
    for (const failure of discovery.errors) {
      log.warn('source failed', { source: failure.source, error: failure.error });
    }

    const merged = resolved.mergeToSnapshots(discovery.entries);
    // Two lanes from one discovery: demand (trending lists) and supply (new
    // pools). `discovered` keeps meaning "trending tokens" across versions.
    const { trending: snapshots, launches } = resolved.splitLanes(merged);
    stats.discovered = snapshots.length;

    // Before the trending filter, on purpose: reaching a list is the event,
    // whether or not the token then clears the research thresholds.
    const laneAlerts: Alert[] = [];
    try {
      laneAlerts.push(...(await reconcileWatchlist(id, snapshots, store, resolved, launchStats, log.child('watchlist'))));
    } catch (error) {
      stats.sourceErrors.push({ source: 'watchlist', error: errorMessage(error) });
      log.error('watchlist reconciliation failed', { error: errorMessage(error) });
    }

    // Before the launch lane, so a launch judged this run is compared against
    // sightings that already existed: the crowd may have been there first.
    try {
      await collectSocial(app, store, resolved, stats, log.child('social'));
    } catch (error) {
      stats.sourceErrors.push({ source: 'social', error: errorMessage(error) });
      log.error('social collection failed', { error: errorMessage(error) });
    }

    // The per-run ceiling, shrunk to what the last 24 h leave under the daily one.
    const perDay = app.llm.maxCostUsdPerDay;
    const spent24h = perDay > 0 && !options.skipLlm ? await spendLast24h(store, id, log) : undefined;
    const limit =
      spent24h === undefined ? app.llm.maxCostUsdPerRun : Math.min(app.llm.maxCostUsdPerRun, Math.max(0, perDay - spent24h));
    const budget: LlmBudget = { spent: 0, limit, exhausted: limit <= 0 };
    if (budget.exhausted && !options.skipLlm) {
      if (spent24h !== undefined && app.llm.maxCostUsdPerRun > 0) {
        const detail = `daily LLM ceiling reached: $${spent24h.toFixed(4)} of $${perDay} in the last 24 h; no LLM work this run`;
        stats.sourceErrors.push({ source: BUDGET_SOURCE, error: detail });
        log.warn(detail, { spent24hUsd: spent24h, ceilingUsd: perDay });
      } else {
        log.warn('LLM budget is zero; running market-only', {
          maxCostUsdPerRun: app.llm.maxCostUsdPerRun,
        });
      }
    }

    const analyzerCtx: AnalyzerContext = { app, logger: log.child('chain') };
    const researchCtx: ResearchContext = {
      app,
      logger: log.child('research'),
      cacheGet: (key) => store.getCachedEvidence(key, app.pipeline.reanalyseAfterHours),
      cachePut: (key, url, content) => store.putCachedEvidence(key, url, content),
    };

    // ---- Research routine (docs/research-routine.md) -------------------------
    // Set up before the launch lane: both lanes add to one dispatch list, and
    // the single trigger fires after both. `app.routine.mode` is already
    // effective (api when the trigger secrets are missing).
    if (app.routine.mode === 'api' && app.routine.requestedMode && app.routine.requestedMode !== 'api') {
      log.info('research routine off: ROUTINE_TRIGGER_URL or ROUTINE_TRIGGER_TOKEN is not set; researching through the API', {
        requested: app.routine.requestedMode,
      });
    }
    const routineOn =
      app.routine.mode !== 'api' && resolved.loadRoutineReport !== undefined && resolved.routineToken !== undefined;
    const routineStats = routineOn ? emptyRoutineStats() : undefined;
    if (routineStats) stats.routine = routineStats;
    const toDispatch: RoutineToken[] = [];
    let dispatches = new Map<string, DispatchRecord>();
    if (routineOn) {
      try {
        dispatches = lastDispatches(await store.listRuns(DAILY_SPEND_RUN_LIMIT), id);
      } catch (error) {
        log.warn('could not read earlier dispatches; treating every token as new', { error: errorMessage(error) });
      }
    }
    const routineBatch: RoutineBatch | undefined = routineStats ? { stats: routineStats, toDispatch, dispatches } : undefined;

    // ---- Launch lane: first, so the verdict at launch gets the budget first ---
    // The point of the project is judging a meme before its token trends, not
    // after; trending research only gets what the launch lane leaves.
    if (launches.length > 0) {
      try {
        laneAlerts.push(
          ...(await runLaunchLane(launches, {
            runId: id,
            app,
            store,
            deps: resolved,
            log: log.child('launches'),
            budget,
            stats: launchStats,
            sourceErrors: stats.sourceErrors,
            skipLlm: options.skipLlm === true,
            concurrency,
            analyzerCtx,
            researchCtx,
            routine: routineBatch,
          })),
        );
      } catch (error) {
        stats.sourceErrors.push({ source: 'launches', error: errorMessage(error) });
        log.error('launch lane failed', { error: errorMessage(error) });
      }
      stats.llmCostUsd = Number(budget.spent.toFixed(6));
    }

    const filtered = resolved.filterSnapshots(snapshots, app.pipeline);
    stats.afterFilter = filtered.kept.length;
    for (const drop of filtered.dropped) {
      log.debug('dropped by filter', { tokenId: drop.tokenId, reason: drop.reason });
    }

    // ---- Fuzzy band: near-misses the model vouches for join the candidates ---
    // After the launch lane, so the budget it spent is already on the books.
    const fuzzyKept = await triageNearMisses(filtered.nearMiss ?? [], {
      app,
      store,
      deps: resolved,
      log: log.child('fuzzy'),
      budget,
      stats,
      runId: id,
      skipLlm: options.skipLlm === true,
    });
    const candidates = [...filtered.kept, ...fuzzyKept];

    const triaged = deferAboveSoftCap(resolved.triageOrder(candidates), app.pipeline.maxMarketCapUsd);
    // With chains configured, they take turns at the cap, CHAIN_PRIORITY
    // first; otherwise the cross-source sort decides alone.
    const cap = Math.max(0, app.pipeline.maxTokensPerRun);
    selected = app.pipeline.chains.length > 1 ? selectByChain(triaged, cap, CHAIN_PRIORITY) : triaged.slice(0, cap);
    if (stats.fuzzy && fuzzyKept.length > 0) {
      const kept = new Set(fuzzyKept.map((s) => s.tokenId));
      stats.fuzzy.selected = selected.filter((s) => kept.has(s.tokenId)).map((s) => s.tokenId);
      for (const tokenId of stats.fuzzy.selected) log.info('fuzzy near-miss selected', { tokenId });
    }
    log.info('discovery complete', {
      entries: discovery.entries.length,
      merged: snapshots.length,
      kept: filtered.kept.length,
      fuzzyKept: fuzzyKept.length,
      selected: selected.length,
    });

    // Persisted up front: a crash during analysis still leaves a readable run.
    for (const snapshot of selected) {
      await store.saveSnapshot(id, snapshot);
    }

    // ---- Stage 3-5: per-token treatment, bounded and budgeted ----------------
    let researcher: ProvenanceResearcher | undefined;
    let researcherFailed = false;
    const tracked = app.walletsMatch ? await loadTrackedIndex(store, log) : new Map();
    outcomes = await mapLimit(selected, concurrency, async (snapshot): Promise<TokenOutcome> => {
      const tokenLog = log.child(snapshot.symbol || snapshot.tokenId);
      try {
        let chain: ChainAnalysis | undefined;
        try {
          // Contractually never throws, but a broken analyser must not be fatal.
          chain = await resolved.analyzeToken(snapshot, analyzerCtx);
          applySmartMoney(chain, tracked, tokenLog);
          await store.saveChainAnalysis(id, chain);
        } catch (error) {
          tokenLog.warn('chain analysis failed', { error: errorMessage(error) });
        }

        // ---- Stage 4: reuse a recent report instead of paying for it again ---
        let provenance: ProvenanceReport | undefined;
        let reused = false;
        const prior = await store.latestProvenance(snapshot.tokenId).catch(() => null);
        if (prior && hoursBetween(prior.generatedAt) < app.pipeline.reanalyseAfterHours) {
          provenance = prior;
          reused = true;
          tokenLog.info('reusing provenance report', {
            ageHours: Number(hoursBetween(prior.generatedAt).toFixed(1)),
          });
        }

        // ---- Stage 4b: the routine's committed report, or a reason to wait ---
        let viaApi = provenance === undefined;
        if (provenance === undefined && routineOn && routineStats) {
          const load = resolved.loadRoutineReport!(app.routine.reportsDir, snapshot, {
            maxAgeHours: app.pipeline.reanalyseAfterHours,
          });
          if (load.kind === 'invalid') {
            routineStats.invalid += 1;
            stats.sourceErrors.push({
              source: ROUTINE_SOURCE,
              error: `${snapshot.tokenId}: ${load.issues.slice(0, 2).join('; ')}`,
            });
          }
          const action = routineAction(load, dispatches.get(snapshot.tokenId), app.routine);
          if (action === 'use' && load.kind === 'report') {
            await store.saveProvenance(id, load.report);
            provenance = load.report;
            routineStats.loaded += 1;
            tokenLog.info('loaded routine report', { repairs: load.repairs.length });
          } else if (action === 'skip') {
            routineStats.skipped += 1;
            tokenLog.info('routine judged it not worth a report; market-only score');
          } else if (action === 'wait') {
            routineStats.waiting += 1;
            tokenLog.info('waiting on the routine; market-only score');
          } else if (action === 'dispatch') {
            toDispatch.push(resolved.routineToken!(snapshot, chain));
            tokenLog.info('sending to the routine; market-only score');
          } else if (app.routine.mode !== 'api-then-routine') {
            // The API is the first choice in api-then-routine, not a fallback.
            routineStats.fellBack += 1;
            tokenLog.info('routine did not deliver; researching through the API');
          }
          viaApi = action === 'api';
        }

        // `api-then-routine`: what the API cannot do goes to the routine, not market-only.
        const overflow = (reason: string) => {
          const queued = overflowToRoutine(routineBatch, app.routine, () => resolved.routineToken?.(snapshot, chain));
          if (queued) tokenLog.info('API cannot research it; sending to the routine', { reason });
        };

        if (!viaApi) {
          // Settled above: reused, loaded from the routine, or left to it.
        } else if (options.skipLlm) {
          tokenLog.debug('llm disabled; market-only score');
        } else if (budget.exhausted) {
          tokenLog.warn('llm budget exhausted; market-only score');
          overflow('budget');
        } else if (researcherFailed) {
          tokenLog.debug('researcher unavailable; market-only score');
          overflow('researcher');
        } else {
          const evidence = await resolved.collectEvidence(snapshot, researchCtx);
          if (!researcher) {
            try {
              researcher = resolved.createResearcher(app, log);
            } catch (error) {
              researcherFailed = true;
              stats.sourceErrors.push({ source: 'research', error: errorMessage(error) });
              tokenLog.error('researcher unavailable', { error: errorMessage(error) });
              overflow('researcher');
            }
          }
          if (researcher) {
            const report = await researcher.research(snapshot, chain, evidence, researchCtx);

            // ---- Stage 5: cost ceiling ---------------------------------------
            spend(budget, report.usage?.costUsd ?? 0, stats.sourceErrors, log);
            stats.llmCostUsd = Number(budget.spent.toFixed(6));

            // A failed call is not a report. Saving it would be reused as one
            // until the re-analysis TTL, so the token scores market-only and
            // the next run tries again.
            const failed = report.anchor?.failed;
            if (failed !== undefined) {
              tokenLog.warn('research failed; not saved', { error: failed });
              llmFailed(budget, `research:${snapshot.tokenId}`, failed, stats.sourceErrors, log);
              overflow('failed');
            } else {
              await store.saveProvenance(id, report);
              provenance = report;
            }
          }
        }

        const score = resolved.scoreToken({ snapshot, chain, provenance }, app.scoring);
        // Fetched before the new score lands so `history` is strictly prior runs.
        const history = await store.scoreHistory(snapshot.tokenId).catch(() => [] as ProvenanceScore[]);
        await store.saveScore(id, score);

        // ---- Stage 6a: rules are evaluated here, delivery is batched later ---
        const ruleInput: AlertRuleInput = {
          snapshot,
          chain,
          provenance,
          score,
          config: app,
          history,
        };
        const alerts = resolved.createAlerts(id, ruleInput, resolved.defaultRules);

        return { tokenId: snapshot.tokenId, status: reused ? 'reused' : 'analysed', alerts };
      } catch (error) {
        const message = errorMessage(error);
        tokenLog.error('token failed', { error: message });
        return { tokenId: snapshot.tokenId, status: 'failed', error: message, alerts: [] };
      }
    });

    // One trigger per run, for every token still without a report, from either
    // lane (a launches-only run fires too). Not on --no-llm or a dry run:
    // firing starts a real session.
    if (routineStats && toDispatch.length > 0) {
      if (options.skipLlm || app.pipeline.dryRun) {
        log.info('routine dispatch skipped', { tokens: toDispatch.length, reason: options.skipLlm ? 'llm disabled' : 'dry run' });
      } else if (!resolved.routinePayloadText || !resolved.fireRoutine) {
        log.warn('routine dispatch unavailable in this build');
      } else {
        const payload = resolved.routinePayloadText({
          batchId: `${id}-routine`,
          runId: id,
          fileVersion: 1,
          reportsDir: app.routine.reportsDir,
          tokens: toDispatch,
        });
        const fired = await resolved.fireRoutine(app.routine, payload.text);
        routineStats.dispatched = payload.sent;
        routineStats.dispatchOk = fired.ok;
        if (fired.sessionUrl) routineStats.sessionUrl = fired.sessionUrl;
        if (payload.dropped.length > 0) {
          log.warn('routine payload over the size cap; tokens left for the next run', { dropped: payload.dropped });
        }
        if (fired.ok) {
          log.info('routine dispatched', { tokens: payload.sent.length, session: fired.sessionUrl });
        } else {
          stats.sourceErrors.push({ source: ROUTINE_SOURCE, error: `trigger failed: ${fired.error ?? 'unknown'}` });
          log.error('routine trigger failed', { error: fired.error, status: fired.status });
        }
      }
    }

    for (const outcome of outcomes) {
      if (outcome.status === 'analysed') stats.analysed += 1;
      else if (outcome.status === 'reused') stats.reused += 1;
      else stats.sourceErrors.push({ source: `token:${outcome.tokenId}`, error: outcome.error ?? 'unknown' });
    }

    try {
      await sweepDormant(app, store, launchStats, log.child('watchlist'));
    } catch (error) {
      log.warn('dormancy sweep failed', { error: errorMessage(error) });
    }

    try {
      await reconcileSocial(store, stats, log.child('social'));
    } catch (error) {
      stats.sourceErrors.push({ source: 'social', error: errorMessage(error) });
      log.error('social reconciliation failed', { error: errorMessage(error) });
    }

    // ---- Stage 6b: dispatch and persist -------------------------------------
    const alerts = [...outcomes.flatMap((outcome) => outcome.alerts), ...laneAlerts];
    stats.alertsFired = alerts.length;
    if (alerts.length > 0) {
      const sinks = selectSinks(resolved.createSinks(app, log), app.pipeline.dryRun);
      if (app.pipeline.dryRun) {
        log.info('dry run: remote alert channels suppressed', { alerts: alerts.length });
      }
      let deliveries = new Map<string, DeliveryResult[]>();
      try {
        deliveries = await resolved.dispatchAlerts(alerts, sinks, log);
      } catch (error) {
        stats.sourceErrors.push({ source: 'alerts', error: errorMessage(error) });
        log.error('alert dispatch failed', { error: errorMessage(error) });
      }
      for (const alert of alerts) {
        try {
          await store.saveAlert(alert, deliveries.get(alert.id) ?? []);
        } catch (error) {
          log.error('failed to persist alert', { alert: alert.id, error: errorMessage(error) });
        }
      }
    }

    // ---- Outcomes: label scores old enough to have one (docs/calibration.md) --
    // Last, so it never delays an alert. Full lane only, and never in a dry
    // run: it is the one step that writes labels from a network read.
    const fetcherFor = resolved.createPairFetcher;
    if (stats.lane === 'full' && app.outcomes.enabled && !app.pipeline.dryRun && fetcherFor) {
      try {
        const result = await collectOutcomes(app, store, fetcherFor(app, log), log.child('outcomes'));
        stats.outcomes = result.stats;
        stats.sourceErrors.push(...result.errors);
      } catch (error) {
        stats.sourceErrors.push({ source: OUTCOMES_SOURCE, error: errorMessage(error) });
        log.error('outcome labelling failed', { error: errorMessage(error) });
      }
    }

    status = resolveStatus(selected.length, stats);
  } catch (error) {
    fatal = errorMessage(error);
    status = 'failed';
    log.error('run failed', { error: fatal });
  } finally {
    stats.durationMs = Date.now() - startedMs;
    try {
      await store.finishRun(id, status, stats, fatal);
    } catch (error) {
      log.error('failed to finish run', { error: errorMessage(error) });
    }
    await store.close().catch(() => undefined);
  }

  log.info('run complete', { id, status, ...stats, sourceErrors: stats.sourceErrors.length });

  const record: RunRecord = {
    id,
    startedAt,
    finishedAt: nowIso(),
    status,
    stats,
  };
  if (fatal) record.error = fatal;
  return record;
}

interface FuzzyContext {
  app: AppConfig;
  store: ProvenanceStore;
  deps: PipelineDeps;
  log: Logger;
  budget: LlmBudget;
  stats: RunStats;
  runId: string;
  skipLlm: boolean;
}

/** Source tag for a failed triage call in `stats.sourceErrors`. */
export const TRIAGE_SOURCE = 'triage';

/**
 * Asks the model which near-misses have a narrative worth a slot, and returns
 * the ones it kept. Fails closed: with no LLM work (`--no-llm`, an exhausted
 * budget, no triage dep, a tolerance of 0) every near-miss stays dropped, and
 * a failed call keeps none. Rejections are recorded in `stats.fuzzy.rejected`
 * so the next runs inside the cooldown skip them without a call.
 */
async function triageNearMisses(
  nearMiss: readonly { snapshot: TokenSnapshot; reasons: string[] }[],
  ctx: FuzzyContext,
): Promise<TokenSnapshot[]> {
  if (nearMiss.length === 0) return [];
  const { app, deps, log, budget, stats } = ctx;
  const fuzzy: FuzzyStats = { nearMiss: nearMiss.length, triaged: 0, kept: 0, costUsd: 0, rejected: [] };
  stats.fuzzy = fuzzy;
  log.info('near-misses found', { count: nearMiss.length });

  if (ctx.skipLlm || budget.exhausted || !deps.triageNearMisses) {
    log.debug('near-misses dropped: no LLM triage available', {
      reason: ctx.skipLlm ? 'llm disabled' : budget.exhausted ? 'budget exhausted' : 'no triage dep',
    });
    return [];
  }

  // Not shown again while a recent run's rejection still stands.
  let cooling = new Set<string>();
  try {
    cooling = recentRejections(await ctx.store.listRuns(DAILY_SPEND_RUN_LIMIT), ctx.runId, app.pipeline.triageCooldownHours);
  } catch (error) {
    log.warn('could not read earlier rejections; triaging every near-miss', { error: errorMessage(error) });
  }
  const fresh = nearMiss.filter((n) => !cooling.has(n.snapshot.tokenId));
  if (fresh.length < nearMiss.length) log.info('near-misses in cooldown skipped', { count: nearMiss.length - fresh.length });
  if (fresh.length === 0) return [];

  // Best candidates first, so the cap drops the least promising.
  const bySnapshot = new Map(fresh.map((n) => [n.snapshot.tokenId, n]));
  const ordered = deps.triageOrder(fresh.map((n) => n.snapshot)).map((s) => bySnapshot.get(s.tokenId)!);
  const result = await deps.triageNearMisses(app, log, ordered);
  if (!result.called) return [];

  fuzzy.triaged = result.sent.length;
  fuzzy.costUsd = Number(result.costUsd.toFixed(6));
  spend(budget, result.costUsd, stats.sourceErrors, log);
  stats.llmCostUsd = Number(budget.spent.toFixed(6));
  if (result.failed !== undefined) {
    llmFailed(budget, TRIAGE_SOURCE, result.failed, stats.sourceErrors, log);
    return [];
  }

  const decided = new Map(result.decisions.map((d) => [d.tokenId, d]));
  const keptSnapshots: TokenSnapshot[] = [];
  for (const sentId of result.sent) {
    const decision = decided.get(sentId);
    if (!decision) continue; // Unanswered: not kept, and not rejected either, so it is asked again.
    log.debug('triage decision', { tokenId: sentId, keep: decision.keep, reason: decision.reason });
    if (decision.keep) keptSnapshots.push(bySnapshot.get(sentId)!.snapshot);
    else fuzzy.rejected!.push(sentId);
  }
  fuzzy.kept = keptSnapshots.length;
  return keptSnapshots;
}

/** Tokens rejected by the triage of any other run that started within `cooldownHours`. */
export function recentRejections(runs: readonly RunRecord[], excludeId: string, cooldownHours: number, nowMs = Date.now()): Set<string> {
  const rejected = new Set<string>();
  if (cooldownHours <= 0) return rejected;
  const since = nowMs - cooldownHours * 3_600_000;
  for (const run of runs) {
    if (run.id === excludeId || Date.parse(run.startedAt) < since) continue;
    for (const tokenId of run.stats.fuzzy?.rejected ?? []) rejected.add(tokenId);
  }
  return rejected;
}

/**
 * LLM spend recorded by every other run in the trailing 24 hours. A run still
 * in flight counts with what it has recorded, which is nothing until it
 * finishes; the per-run ceiling bounds that gap. A store that cannot answer
 * returns undefined and the run keeps its per-run ceiling.
 */
async function spendLast24h(store: ProvenanceStore, currentRunId: string, log: Logger): Promise<number | undefined> {
  try {
    return dailySpend(await store.listRuns(DAILY_SPEND_RUN_LIMIT), currentRunId, Date.now());
  } catch (error) {
    log.warn('could not read the last 24 h of spend; per-run ceiling only', { error: errorMessage(error) });
    return undefined;
  }
}

/** Enough rows for 24 h at the fastest cadence: 48 launch-lane runs plus 24 full ones, with room. */
const DAILY_SPEND_RUN_LIMIT = 200;

export function dailySpend(runs: RunRecord[], excludeId: string, nowMs: number): number {
  const since = nowMs - 24 * 3_600_000;
  let total = 0;
  for (const run of runs) {
    if (run.id === excludeId || Date.parse(run.startedAt) < since) continue;
    total += run.stats.llmCostUsd ?? 0;
  }
  return total;
}

/**
 * `failed` means the run produced nothing usable; `partial` means it produced
 * something but a source, a token, the researcher or the cost ceiling degraded
 * it. A quiet market — no token clearing the filters, nothing broken — is `ok`.
 */
export function resolveStatus(selectedCount: number, stats: RunStats): RunStatus {
  // A catalogued launch is usable output too: a run whose trending sources all
  // failed but whose launch lane worked is degraded, not dead.
  const usable = stats.analysed + stats.reused + (stats.launches?.catalogued ?? 0);
  // A failed social feed or outcome lookup degrades a run but cannot fail a
  // quiet one: both measure the pipeline, neither is its output.
  const fatal = stats.sourceErrors.filter(
    (failure) => !isSocialSource(failure.source) && failure.source !== OUTCOMES_SOURCE,
  );
  // Candidates read and then all rejected on merit (filters, the launch gates)
  // mean the sources that answered did their job: one chain's node refusing
  // a range degrades that run, it does not make an empty one a failure.
  const judged = stats.discovered + (stats.launches?.discovered ?? 0) > 0;
  if (selectedCount > 0 && usable === 0) return 'failed';
  if (selectedCount === 0 && usable === 0 && fatal.length > 0 && !judged) return 'failed';
  if (stats.sourceErrors.length > 0) return 'partial';
  return 'ok';
}
