#!/usr/bin/env bun
/**
 * `bun run apps/worker/src/cli.ts <command> [flags]`
 *
 * Exit codes are part of the contract with the cron workflow:
 *   0  the command did what it said
 *   1  the run failed (or an alert channel rejected us)
 *   2  configuration error — the message names the variable to set
 */
import { appendFile } from 'node:fs/promises';
import {
  type Alert,
  type AppConfig,
  type Logger,
  type ProvenanceReport,
  type TokenDossier,
  type TokenSnapshot,
  type WatchEntry,
  createLogger,
  loadConfig,
  nowIso,
  parseTokenId,
  runId as newRunId,
} from '@provenance/core';
import {
  type CommandName,
  type ParsedArgs,
  applyFlags,
  flagBool,
  flagNumber,
  flagString,
  llmDisabled,
  parseArgs,
  validateEnv,
  validateTokenId,
} from './args';
import { type PipelineDeps, loadRuntimeDeps } from './deps';
import { type SetupStore, briefAlerts, briefSettings, runBrief, usableModels, writeStepSummary } from './brief';
import type { SqlExecutor } from './brief/queries';
import type { FetchLike } from './brief/regime';
import { runPipeline } from './pipeline';
import { runIngest } from './ingest';
import { runResearchOne } from './research-one';
import { collectOutcomes, onePerTokenDay } from './outcomes';
import {
  DEFAULT_GENERATION_BONUS,
  DEFAULT_WEIGHTS,
  calibrate,
  formatCalibration,
  resolveScoringOverrides,
} from '@provenance/alerts';
import { RUN_HISTORY_LIMIT, decideCadence, inSlot } from './cadence';
import { createPairFetcher } from './outcomes';
import {
  type WalletsFlags,
  realHistory,
  walletsActivity,
  walletsBackfill,
  walletsFunders,
  walletsImport,
  walletsRank,
  walletsShow,
} from './wallets';
import {
  type ReportFormat,
  type Style,
  createStyle,
  dossierTable,
  launchSummary,
  renderDossier,
  renderRun,
  snapshotTable,
  socialSummary,
  statusColor,
  watchTable,
} from './format';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_CONFIG = 2;

const HELP = `provenance — recycled-narrative scanner

usage: bun run apps/worker/src/cli.ts <command> [options]

commands:
  run                      discover, analyse, research, score, alert
  discover                 discovery only; print the merged, triaged table
  launches                 launch lane only: new pools and their market-gate results
  watchlist                every launch judged: anchored/forced/unclear, and what happened next
  analyze <chain:address>  full treatment of one token, printed as a dossier
  migrate                  apply database migrations
  seed                     load demo data into the database
  alerts:test              push a synthetic alert through every configured channel
  report                   print a run's results
  brief                    daily brief + setups ledger from stored runs (docs/brief-routine.md);
                           writes only the setups table, delivers through the alert channels
  cadence                  is this hour due a full run? reads stored runs, writes nothing;
                           sets due=true|false in $GITHUB_OUTPUT for the hourly workflow
  outcomes                 label scores older than OUTCOME_HORIZON_HOURS from DexScreener
                           (the full run's last step, on its own); --dry-run: count only
  calibrate                fit the score's components to the outcomes; reads only, writes nothing,
                           suggests SCORE_WEIGHTS / GENERATION_BONUS (docs/calibration.md)
  ingest                   load routine reports from the reports dir into the database: score,
                           alert rules, saved under an "ingest" run (docs/research-routine.md);
                           no LLM, no API key; --dir <path>, --since-hours N
  research --token chain:address
                           research one token now, per --research-mode (default: RESEARCH_MODE),
                           saved under a "manual" run; a routine report arrives through ingest
  wallets <sub>            wallet crossover, manual and evidence-only (docs/wallets.md):
                           import <file> | backfill [--token id] [--limit N] | activity [--max N] [--refresh]
                           | rank | show [--top N] [--wallet addr] | funders [--top N] [--wallet a,b]
                           (read-only: do the top wallets share a funder?); each takes --dry-run
  help, version

options:
  --dry-run, -n            do not deliver alerts to remote channels (brief: also write nothing)
  --fixtures               read recorded payloads; no network, no API key
  --limit N                cap tokens analysed this run
  --chains sol,base        restrict to these chains
  --sources dexscreener,…  restrict to these trending sources
  --no-llm                 skip the research stage entirely (brief: deterministic, no setups)
  --run <id>               report: which run (default: the latest)
  --status active|expressed|dormant|dismissed   watchlist: filter by status
  --verdict anchored|forced|unclear            watchlist: filter by verdict
  --lane launches          run: the launch lane only (a full run includes it)
  --token chain:address    research: the token to research
  --research-mode MODE     research: api | api-then-routine | routine | routine-then-api
  --dir PATH               ingest: reports directory (default ROUTINE_REPORTS_DIR or research/reports)
  --since-hours N          ingest: skip files generated more than N hours ago
  --format table|json|markdown
  --token <chain:address>  wallets backfill: just this winner
  --max N, --top N         wallets activity: wallets measured; wallets show/funders: rows
  --wallet <address>       wallets show: one wallet and the winners it hit; funders: a,b,…
  --json                   calibrate: print the report as JSON
  --verbose, -v            debug logging
  --no-color               disable ANSI colour (also honoured: NO_COLOR)
`;

function print(line: string): void {
  console.log(line);
}

function fail(style: Style, messages: string[]): number {
  for (const message of messages) console.error(style.red(`error: ${message}`));
  return EXIT_CONFIG;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A stand-in snapshot so `analyze` works on a token that is not trending today. */
function bareSnapshot(id: string): TokenSnapshot {
  const { chain, address } = parseTokenId(id);
  return {
    tokenId: `${chain}:${address}`,
    chain,
    tokenAddress: address,
    symbol: address.slice(0, 6),
    name: address,
    socials: {},
    metrics: {},
    pairs: [],
    appearances: [],
    bestRank: 999,
    sourceCount: 0,
    capturedAt: nowIso(),
  };
}

async function cmdRun(
  app: AppConfig,
  parsed: ParsedArgs,
  logger: Logger,
  deps: PipelineDeps,
  style: Style,
): Promise<number> {
  const record = await runPipeline(app, logger, deps, {
    skipLlm: llmDisabled(app, parsed),
    lane: flagString(parsed.flags, 'lane') === 'launches' ? 'launches' : 'full',
  });
  print('');
  print(
    `${style.bold('run')} ${record.id} ${statusColor(style, record.status)} ` +
      style.dim(
        `discovered=${record.stats.discovered} kept=${record.stats.afterFilter} analysed=${record.stats.analysed} reused=${record.stats.reused} alerts=${record.stats.alertsFired} cost=$${record.stats.llmCostUsd.toFixed(4)}`,
      ),
  );
  const lanes = launchSummary(record.stats);
  if (lanes) print(style.dim(lanes));
  const social = socialSummary(record.stats);
  if (social) print(style.dim(social));
  for (const failure of record.stats.sourceErrors) {
    print(style.yellow(`! ${failure.source}: ${failure.error}`));
  }
  return record.status === 'failed' ? EXIT_FAILED : EXIT_OK;
}

/**
 * Smoke test for the supply side: only the launches source runs, and each new
 * pool is shown with its market-gate verdict. No RPC beyond discovery, no LLM.
 */
async function cmdLaunches(app: AppConfig, logger: Logger, deps: PipelineDeps, style: Style): Promise<number> {
  const only: AppConfig = {
    ...app,
    launches: { ...app.launches, enabled: true },
    pipeline: {
      ...app.pipeline,
      sources: app.pipeline.sources.map((source) => ({ ...source, enabled: source.id === 'launches' })),
    },
  };
  const discovery = await deps.discoverTrending(only, logger);
  const { launches } = deps.splitLanes(deps.mergeToSnapshots(discovery.entries));
  const notes = new Map<string, string>();
  for (const snapshot of launches) {
    const gate = deps.gateLaunchMarket(snapshot, app.launches);
    notes.set(snapshot.tokenId, gate.passed ? style.green('market gate ok') : style.dim(gate.reasons.join('; ')));
  }
  print(style.dim(`${discovery.entries.length} new pools → ${launches.length} launch-only tokens`));
  print(snapshotTable(launches, style, notes));
  for (const failure of discovery.errors) {
    print(style.yellow(`! ${failure.source}: ${failure.error}`));
  }
  return discovery.errors.length > 0 && launches.length === 0 ? EXIT_FAILED : EXIT_OK;
}

async function cmdWatchlist(app: AppConfig, parsed: ParsedArgs, deps: PipelineDeps, style: Style): Promise<number> {
  const status = flagString(parsed.flags, 'status');
  if (status !== undefined && !['active', 'expressed', 'dormant', 'dismissed'].includes(status)) {
    return fail(style, [`--status must be active, expressed, dormant or dismissed (got ${status})`]);
  }
  const verdict = flagString(parsed.flags, 'verdict');
  if (verdict !== undefined && !['anchored', 'forced', 'unclear'].includes(verdict)) {
    return fail(style, [`--verdict must be anchored, forced or unclear (got ${verdict})`]);
  }
  const store = deps.createStore(app);
  try {
    await store.migrate();
    const entries = await store.listWatch({
      ...(status ? { status: status as WatchEntry['status'] } : {}),
      ...(verdict ? { verdict: verdict as WatchEntry['anchor']['verdict'] } : {}),
      limit: 200,
    });
    if (entries.length === 0) {
      print(style.dim('watchlist is empty'));
      return EXIT_OK;
    }
    print(watchTable(entries, style));
    // The verdict's track record: how often each call went on to trend.
    const summary = (['anchored', 'forced', 'unclear'] as const)
      .map((v) => {
        const judged = entries.filter((entry) => entry.anchor.verdict === v);
        const trended = judged.filter((entry) => entry.expressedAt !== undefined).length;
        return judged.length > 0 ? `${v} ${trended}/${judged.length} trended` : undefined;
      })
      .filter((line): line is string => line !== undefined);
    if (summary.length > 0) print(style.dim(`\n${summary.join(' · ')}`));
  } finally {
    await store.close().catch(() => undefined);
  }
  return EXIT_OK;
}

async function cmdDiscover(
  app: AppConfig,
  logger: Logger,
  deps: PipelineDeps,
  style: Style,
): Promise<number> {
  const discovery = await deps.discoverTrending(app, logger);
  const merged = deps.mergeToSnapshots(discovery.entries);
  const { kept, dropped } = deps.filterSnapshots(merged, app.pipeline);
  const triaged = deps.triageOrder(kept);

  print(
    style.dim(
      `${discovery.entries.length} entries → ${merged.length} tokens → ${kept.length} after filter`,
    ),
  );
  print(snapshotTable(triaged, style));
  if (dropped.length > 0) {
    print('');
    print(style.dim(`dropped ${dropped.length}:`));
    for (const drop of dropped) print(style.dim(`  ${drop.tokenId}: ${drop.reason}`));
  }
  for (const failure of discovery.errors) {
    print(style.yellow(`! ${failure.source}: ${failure.error}`));
  }
  return discovery.errors.length > 0 && kept.length === 0 ? EXIT_FAILED : EXIT_OK;
}

async function cmdAnalyze(
  app: AppConfig,
  parsed: ParsedArgs,
  logger: Logger,
  deps: PipelineDeps,
  style: Style,
): Promise<number> {
  const target = parsed.positionals[0] ?? '';
  const { chain: wantedChain, address } = parseTokenId(target);
  const id = `${wantedChain}:${address}`;
  const store = deps.createStore(app);

  try {
    await store.migrate();

    // Prefer a real trending row so the dossier carries real market numbers.
    let snapshot: TokenSnapshot | undefined;
    try {
      const discovery = await deps.discoverTrending(app, logger);
      snapshot = deps
        .mergeToSnapshots(discovery.entries)
        .find((candidate) => candidate.tokenId.toLowerCase() === id.toLowerCase());
    } catch (error) {
      logger.warn('discovery failed; falling back to a bare snapshot', { error: errorMessage(error) });
    }
    if (!snapshot) {
      logger.warn('token not on any trending list; market metrics will be empty', { tokenId: id });
      snapshot = bareSnapshot(id);
    }

    const chain = await deps.analyzeToken(snapshot, { app, logger: logger.child('chain') });

    let provenance: ProvenanceReport | undefined;
    if (!llmDisabled(app, parsed)) {
      const ctx = {
        app,
        logger: logger.child('research'),
        cacheGet: (key: string) => store.getCachedEvidence(key, app.pipeline.reanalyseAfterHours),
        cachePut: (key: string, url: string, content: string) => store.putCachedEvidence(key, url, content),
      };
      const evidence = await deps.collectEvidence(snapshot, ctx);
      provenance = await deps.createResearcher(app, logger).research(snapshot, chain, evidence, ctx);
    } else {
      provenance = (await store.latestProvenance(snapshot.tokenId)) ?? undefined;
    }

    const score = deps.scoreToken({ snapshot, chain, provenance }, app.scoring);
    const history = await store.scoreHistory(snapshot.tokenId);
    const alerts = deps.createAlerts(
      newRunId(),
      { snapshot, chain, provenance, score, config: app, history },
      deps.defaultRules,
    );
    const dossier: TokenDossier = { snapshot, chain, provenance, score, alerts, runId: 'ad-hoc' };
    print(renderDossier(dossier, style));
    return EXIT_OK;
  } finally {
    await store.close().catch(() => undefined);
  }
}

async function cmdIngest(
  app: AppConfig,
  parsed: ParsedArgs,
  logger: Logger,
  deps: PipelineDeps,
  style: Style,
): Promise<number> {
  const since = flagNumber(parsed.flags, 'since-hours').value;
  const result = await runIngest(app, logger, deps, {
    dir: flagString(parsed.flags, 'dir') ?? app.routine.reportsDir,
    ...(since !== undefined ? { sinceHours: since } : {}),
  });
  const { stats } = result;
  print(
    `${style.bold('ingest')} ${style.dim(
      `files=${stats.files} ingested=${stats.ingested.length} already=${stats.alreadyIngested} skipped=${stats.skipped} stale=${stats.stale} invalid=${stats.invalid} no-snapshot=${stats.noSnapshot}`,
    )}`,
  );
  if (result.record) {
    print(`${style.dim('run')} ${result.record.id} ${statusColor(style, result.record.status)} ${style.dim(`alerts=${result.record.stats.alertsFired}`)}`);
  } else {
    print(style.dim('nothing to ingest; no run recorded'));
  }
  for (const failure of result.errors) print(style.yellow(`! ${failure.source}: ${failure.error}`));
  return result.record?.status === 'failed' ? EXIT_FAILED : EXIT_OK;
}

async function cmdResearch(
  app: AppConfig,
  parsed: ParsedArgs,
  logger: Logger,
  deps: PipelineDeps,
  style: Style,
): Promise<number> {
  const check = validateTokenId(flagString(parsed.flags, 'token'));
  if (!check.tokenId) return fail(style, [check.error ?? 'invalid --token']);
  if (!deps.createPairFetcher) {
    console.error(style.red('error: no DexScreener fetcher wired into this build'));
    return EXIT_FAILED;
  }
  const result = await runResearchOne(app, logger, deps, {
    tokenId: check.tokenId,
    fetchPairs: deps.createPairFetcher(app, logger),
    skipLlm: llmDisabled(app, parsed),
  });
  const { record } = result;
  print(
    `${style.bold('research')} ${check.tokenId} ${style.dim(`mode=${app.routine.mode} run=${record.id}`)} ${statusColor(style, record.status)} ` +
      style.dim(
        `${result.outcome}${result.score ? ` score=${result.score.total.toFixed(0)} ${result.score.tier}` : ''} cost=$${record.stats.llmCostUsd.toFixed(4)}`,
      ),
  );
  if (result.outcome === 'dispatched') {
    print(style.dim('sent to the routine; its report is loaded by `ingest` once it is pushed'));
  }
  for (const failure of record.stats.sourceErrors) print(style.yellow(`! ${failure.source}: ${failure.error}`));
  return result.outcome === 'failed' ? EXIT_FAILED : EXIT_OK;
}

async function cmdReport(
  app: AppConfig,
  parsed: ParsedArgs,
  deps: PipelineDeps,
  style: Style,
): Promise<number> {
  const store = deps.createStore(app);
  try {
    const wanted = flagString(parsed.flags, 'run');
    const run = wanted ? await store.getRun(wanted) : await store.latestRun();
    if (!run) {
      console.error(style.red(wanted ? `error: no run ${wanted}` : 'error: no runs recorded yet'));
      return EXIT_FAILED;
    }
    const dossiers = await store.listDossiers({ runId: run.id, orderBy: 'score' });
    const format = (flagString(parsed.flags, 'format') ?? 'table') as ReportFormat;
    print(renderRun(run, dossiers, format, style));
    return run.status === 'failed' ? EXIT_FAILED : EXIT_OK;
  } finally {
    await store.close().catch(() => undefined);
  }
}

async function cmdAlertsTest(
  app: AppConfig,
  logger: Logger,
  deps: PipelineDeps,
  style: Style,
): Promise<number> {
  const alert: Alert = {
    id: `test_${Date.now().toString(36)}`,
    runId: 'alerts-test',
    tokenId: 'solana:TEST',
    rule: 'synthetic',
    severity: 'info',
    title: 'Provenance channel test',
    body: 'If you can read this, the channel credentials work. No token was analysed.',
    markdown: '*Provenance channel test*\nIf you can read this, the channel credentials work.',
    createdAt: nowIso(),
    payload: { synthetic: true },
  };

  const sinks = deps.createSinks(app, logger).filter((sink) => sink.enabled);
  if (sinks.length === 0) {
    console.error(style.red('error: no alert sink is enabled; check the TELEGRAM_/DISCORD_/ALERT_ vars.'));
    return EXIT_CONFIG;
  }
  const results = await deps.dispatchAlerts([alert], sinks, logger);
  let failures = 0;
  for (const delivery of results.get(alert.id) ?? []) {
    if (delivery.ok) print(`${style.green('ok  ')} ${delivery.channel}`);
    else {
      failures += 1;
      print(`${style.red('fail')} ${delivery.channel}: ${delivery.error ?? 'unknown error'}`);
    }
  }
  return failures > 0 ? EXIT_FAILED : EXIT_OK;
}

/** The brief needs raw SQL and the setups helpers, which only the libSQL store has. */
function isBriefStore(store: unknown): store is SetupStore & { raw: SqlExecutor } {
  const candidate = store as Partial<SetupStore> & { raw?: Partial<SqlExecutor> };
  return (
    typeof candidate.listSetups === 'function' &&
    typeof candidate.upsertSetups === 'function' &&
    typeof candidate.raw?.execute === 'function'
  );
}

async function cmdBrief(
  app: AppConfig,
  parsed: ParsedArgs,
  logger: Logger,
  deps: PipelineDeps,
  style: Style,
  env: Record<string, string | undefined>,
  fetchImpl?: FetchLike,
): Promise<number> {
  const dryRun = flagBool(parsed.flags, 'dry-run');
  const settings = briefSettings(env);
  const models = llmDisabled(app, parsed) ? [] : usableModels(app, settings);
  if (!llmDisabled(app, parsed) && models.length === 0) {
    print(style.yellow(`notice: no API key for ${settings.model} or ${settings.fallback}; writing the deterministic brief`));
  }
  const store = deps.createStore(app);
  try {
    if (!isBriefStore(store)) {
      console.error(style.red('error: brief needs the libSQL store (raw SQL and the setups table)'));
      return EXIT_FAILED;
    }
    // No migrate here: brief.yml runs `cli.ts migrate` first, as run-lane.yml does.
    const nowMs = Date.now();
    const result = await runBrief({
      app,
      logger,
      db: store.raw,
      setups: store,
      models,
      maxUsd: settings.maxUsd,
      dryRun,
      now: () => new Date(nowMs),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    print(result.text);
    print('');
    for (const line of result.log) print(style.dim(line));
    const date = new Date(nowMs).toISOString().slice(0, 10);
    await writeStepSummary(env.GITHUB_STEP_SUMMARY, date, result.text).catch((error) =>
      logger.warn('could not write the step summary', { error: errorMessage(error) }),
    );
    if (dryRun) {
      print(style.dim(`dry run: ${result.written.length} setup change(s) not written, ${result.parts.length} message(s) not sent`));
      return EXIT_OK;
    }
    print(style.dim(`wrote ${result.written.length} setup change(s)`));

    // The brief is already on stdout; the console sink would print it twice.
    const sinks = deps.createSinks(app, logger).filter((sink) => sink.enabled && sink.channel !== 'console');
    if (sinks.length === 0) {
      print(style.dim('no alert channel configured; brief printed only'));
      return EXIT_OK;
    }
    let failures = 0;
    // One part at a time, so a multi-part brief arrives in order.
    for (const alert of briefAlerts(result.parts, date, result.curRunId, nowMs)) {
      const delivered = await deps.dispatchAlerts([alert], sinks, logger);
      for (const delivery of delivered.get(alert.id) ?? []) {
        if (delivery.ok) continue;
        failures += 1;
        print(`${style.red('fail')} ${delivery.channel}: ${delivery.error ?? 'unknown error'}`);
      }
    }
    if (failures === 0) print(style.dim(`sent ${result.parts.length} message(s) to ${sinks.map((s) => s.channel).join(', ')}`));
    return failures > 0 ? EXIT_FAILED : EXIT_OK;
  } finally {
    await store.close().catch(() => undefined);
  }
}

async function cmdOutcomes(
  app: AppConfig,
  parsed: ParsedArgs,
  logger: Logger,
  deps: PipelineDeps,
  style: Style,
): Promise<number> {
  const store = deps.createStore(app);
  try {
    await store.migrate();
    const horizonHours = app.outcomes.horizonHours;
    if (flagBool(parsed.flags, 'dry-run')) {
      const pending = onePerTokenDay(await store.outcomeCandidates({ horizonHours }));
      print(style.dim(`dry run: ${pending.length} score(s) past ${horizonHours} h await a label; nothing fetched`));
      return EXIT_OK;
    }
    if (!deps.createPairFetcher) {
      console.error(style.red('error: no DexScreener fetcher wired into this build'));
      return EXIT_FAILED;
    }
    const result = await collectOutcomes(app, store, deps.createPairFetcher(app, logger), logger.child('outcomes'));
    const { stats } = result;
    print(
      `${style.bold('outcomes')} ${style.dim(`horizon=${horizonHours}h pending=${stats.pending} measured=${stats.measured} survived=${stats.survived} no-pair=${stats.notFound} skipped=${stats.skipped}`)}`,
    );
    for (const failure of result.errors) print(style.yellow(`! ${failure.source}: ${failure.error}`));
    return result.errors.length > 0 && stats.measured === 0 && stats.pending > 0 ? EXIT_FAILED : EXIT_OK;
  } finally {
    await store.close().catch(() => undefined);
  }
}

/** Read-only: no migrate, no writes. A suggestion is applied by a person, through the env. */
async function cmdCalibrate(app: AppConfig, parsed: ParsedArgs, deps: PipelineDeps, style: Style): Promise<number> {
  const store = deps.createStore(app);
  try {
    let rows;
    try {
      rows = await store.calibrationRows(app.outcomes.horizonHours);
    } catch (error) {
      if (/no such table/i.test(errorMessage(error))) {
        console.error(style.red('error: no outcomes table yet; run `migrate`, then let full runs label scores (docs/calibration.md)'));
        return EXIT_FAILED;
      }
      throw error;
    }
    const overrides = resolveScoringOverrides(app.scoring);
    for (const warning of overrides.warnings) print(style.yellow(`! ${warning}`));
    const report = calibrate(rows, {
      minRows: app.outcomes.calibrationMinRows,
      currentWeights: overrides.options.weights ?? DEFAULT_WEIGHTS,
      currentGenerationBonus: overrides.options.generationBonus ?? DEFAULT_GENERATION_BONUS,
      horizonHours: app.outcomes.horizonHours,
    });
    print(flagBool(parsed.flags, 'json') ? JSON.stringify(report, null, 2) : formatCalibration(report));
    return EXIT_OK;
  } finally {
    await store.close().catch(() => undefined);
  }
}

/** `wallets <sub>`: manual, evidence-only; see wallets.ts. Network reads are `createPairFetcher` and the chain history fetchers. */
async function cmdWallets(app: AppConfig, parsed: ParsedArgs, logger: Logger, deps: PipelineDeps, style: Style): Promise<number> {
  const [sub, file] = parsed.positionals;
  const subs = ['import', 'backfill', 'activity', 'rank', 'show', 'funders'];
  if (!sub || !subs.includes(sub)) return fail(style, [`wallets needs one of: ${subs.join(', ')}`]);
  const numbers: Partial<Record<'limit' | 'max' | 'top', number>> = {};
  const errors: string[] = [];
  for (const name of ['limit', 'max', 'top'] as const) {
    const parsedNumber = flagNumber(parsed.flags, name);
    if (parsedNumber.error) errors.push(parsedNumber.error);
    else if (parsedNumber.value !== undefined) numbers[name] = Math.max(0, Math.trunc(parsedNumber.value));
  }
  if (errors.length > 0) return fail(style, errors);
  const flags: WalletsFlags = {
    ...numbers,
    ...(flagString(parsed.flags, 'token') ? { token: flagString(parsed.flags, 'token') } : {}),
    ...(flagString(parsed.flags, 'wallet') ? { wallet: flagString(parsed.flags, 'wallet') } : {}),
    ...(flagBool(parsed.flags, 'refresh') ? { refresh: true } : {}),
  };
  const store = deps.createStore(app);
  try {
    await store.migrate();
    const ctx = {
      app,
      store,
      print,
      dryRun: flagBool(parsed.flags, 'dry-run'),
      deps: {
        fetchPairs: (deps.createPairFetcher ?? createPairFetcher)(app, logger),
        history: realHistory,
      },
    };
    switch (sub) {
      case 'import':
        return await walletsImport(ctx, file);
      case 'backfill':
        return await walletsBackfill(ctx, flags);
      case 'activity':
        return await walletsActivity(ctx, flags);
      case 'rank':
        return await walletsRank(ctx);
      case 'funders':
        return await walletsFunders(ctx, flags);
      default:
        return await walletsShow(ctx, flags);
    }
  } finally {
    await store.close().catch(() => undefined);
  }
}

/**
 * The hourly workflow's gate. Always exits 0 with an answer: a database that
 * cannot be read falls back to the base slots, which is the old schedule.
 */
async function cmdCadence(
  app: AppConfig,
  logger: Logger,
  deps: PipelineDeps,
  style: Style,
  env: Record<string, string | undefined>,
  nowMs = Date.now(),
): Promise<number> {
  let due: boolean;
  let level: string;
  const store = deps.createStore(app);
  try {
    const runs = await store.listRuns(RUN_HISTORY_LIMIT);
    const decision = decideCadence(runs, {
      mode: app.cadence.mode,
      nowMs,
    });
    for (const reason of decision.reasons) print(style.dim(reason));
    due = decision.due;
    level = decision.level;
  } catch (error) {
    due = inSlot('base', nowMs);
    level = 'base';
    logger.warn('could not read run history; falling back to the base slots', { error: errorMessage(error) });
  } finally {
    await store.close().catch(() => undefined);
  }
  print(`${style.bold('cadence')} ${level} ${due ? style.green('due') : style.dim('not due')}`);
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `due=${due}\nlevel=${level}\n`);
  return EXIT_OK;
}

export async function main(
  argv: readonly string[],
  overrides: {
    deps?: PipelineDeps;
    env?: Record<string, string | undefined>;
    fetch?: FetchLike;
    /** Injected in tests so the cadence gate's clock is fixed. */
    nowMs?: number;
  } = {},
): Promise<number> {
  const parsed = parseArgs(argv);
  const env = overrides.env ?? process.env;
  const style = createStyle({ noColor: flagBool(parsed.flags, 'no-color'), env });

  if (parsed.errors.length > 0) return fail(style, [...parsed.errors, 'run `help` for usage']);
  const wantsHelp = flagBool(parsed.flags, 'help') || parsed.command === 'help';
  if (wantsHelp || !parsed.command) {
    print(HELP);
    // No command at all is a usage error; asking for help is not.
    return wantsHelp ? EXIT_OK : EXIT_CONFIG;
  }
  if (flagBool(parsed.flags, 'version') || parsed.command === 'version') {
    print('provenance-worker 0.1.0');
    return EXIT_OK;
  }

  const command: CommandName = parsed.command;
  const applied = applyFlags(loadConfig(env), parsed);
  if (applied.errors.length > 0) return fail(style, applied.errors);

  const app = applied.app;
  const envErrors = validateEnv(command, app, parsed);
  if (envErrors.length > 0) return fail(style, envErrors);

  const logger = createLogger(app.logLevel, 'worker');
  const deps = overrides.deps ?? (await loadRuntimeDeps());

  try {
    switch (command) {
      case 'run':
        return await cmdRun(app, parsed, logger, deps, style);
      case 'discover':
        return await cmdDiscover(app, logger, deps, style);
      case 'launches':
        return await cmdLaunches(app, logger, deps, style);
      case 'watchlist':
        return await cmdWatchlist(app, parsed, deps, style);
      case 'analyze':
        return await cmdAnalyze(app, parsed, logger, deps, style);
      case 'migrate': {
        const store = deps.createStore(app);
        try {
          await store.migrate();
          print(style.green(`migrated ${app.databaseUrl}`));
        } finally {
          await store.close().catch(() => undefined);
        }
        return EXIT_OK;
      }
      case 'seed': {
        const store = deps.createStore(app);
        try {
          await store.migrate();
          await deps.seedDemoData(store);
          const dossiers: TokenDossier[] = await store.listDossiers({ limit: 20 });
          print(style.green(`seeded ${dossiers.length} dossiers`));
          if (dossiers.length > 0) print(dossierTable(dossiers, style));
        } finally {
          await store.close().catch(() => undefined);
        }
        return EXIT_OK;
      }
      case 'alerts:test':
        return await cmdAlertsTest(app, logger, deps, style);
      case 'report':
        return await cmdReport(app, parsed, deps, style);
      case 'brief':
        return await cmdBrief(app, parsed, logger, deps, style, env, overrides.fetch);
      case 'cadence':
        return await cmdCadence(app, logger, deps, style, env, overrides.nowMs);
      case 'outcomes':
        return await cmdOutcomes(app, parsed, logger, deps, style);
      case 'calibrate':
        return await cmdCalibrate(app, parsed, deps, style);
      case 'ingest':
        return await cmdIngest(app, parsed, logger, deps, style);
      case 'research':
        return await cmdResearch(app, parsed, logger, deps, style);
      case 'wallets':
        return await cmdWallets(app, parsed, logger, deps, style);
      default:
        print(HELP);
        return EXIT_CONFIG;
    }
  } catch (error) {
    console.error(style.red(`error: ${errorMessage(error)}`));
    if (flagBool(parsed.flags, 'verbose') && error instanceof Error && error.stack) {
      console.error(style.dim(error.stack));
    }
    return EXIT_FAILED;
  }
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2)));
}
