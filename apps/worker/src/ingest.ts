/**
 * `cli.ts ingest`: routine reports into the database, shortly after the
 * routine commits them (docs/research-routine.md).
 *
 * The routine writes `research/reports/<chain>/<address>.json`. Without this
 * step a report would wait for the token to be in a full run's selection
 * again. Here, each file whose token has no newer report in the database is
 * checked with the same validator the API path uses, scored against the
 * token's latest stored snapshot and chain analysis, run through the alert
 * rules, and saved under its own `ingest` run, so the dashboard shows it at once.
 *
 * The `ingest` run is not a full run: `isFullRun` only counts `lane: 'full'`,
 * outcome labelling only reads full runs, and the brief's query A ignores
 * non-full lanes. It carries a copy of the token's snapshot (the dashboard
 * opens a dossier through the run that holds the snapshot), stamped with the
 * ingest time so it is the newest one; the market numbers in it are the last
 * ones stored, not fresh. A pass with nothing to save writes no run at all.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Alert,
  type AppConfig,
  type ChainAnalysis,
  type DeliveryResult,
  type IngestStats,
  type Logger,
  type ProvenanceReport,
  type ProvenanceStore,
  type RunRecord,
  type RunStats,
  type RunStatus,
  type TokenSnapshot,
  normalizeChain,
  nowIso,
  runId as newRunId,
  tokenId as makeTokenId,
} from '@provenance/core';
import type { PipelineDeps } from './deps';
import { selectSinks } from './pipeline';

export const INGEST_SOURCE = 'ingest';
/** A report file is a few KB; anything this large is not one. */
const MAX_FILE_BYTES = 1_000_000;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/;

export interface IngestOptions {
  /** The reports directory (`ROUTINE_REPORTS_DIR`, default `research/reports`). */
  dir: string;
  /** Skip files whose `generatedAt` is older than this many hours. Unset: every file. */
  sinceHours?: number;
  /** Injected in tests so run ids are predictable. */
  runId?: string;
  now?: Date;
}

export interface IngestResult {
  /** Absent when nothing was saved: no run row is written for a no-op pass. */
  record?: RunRecord;
  stats: IngestStats;
  errors: { source: string; error: string }[];
}

export function emptyIngestStats(): IngestStats {
  return { files: 0, ingested: [], alreadyIngested: 0, skipped: 0, stale: 0, invalid: 0, noSnapshot: 0 };
}

interface ReportFile {
  path: string;
  chain: string;
  address: string;
}

/** `<dir>/<chain>/<address>.json`, nothing deeper. Names outside the safe set are ignored. */
export function listReportFiles(dir: string): ReportFile[] {
  const out: ReportFile[] = [];
  let chains: string[];
  try {
    chains = readdirSync(dir);
  } catch {
    return out;
  }
  for (const chain of chains.sort()) {
    if (!SAFE_SEGMENT.test(chain)) continue;
    const chainDir = join(dir, chain);
    let names: string[];
    try {
      if (!statSync(chainDir).isDirectory()) continue;
      names = readdirSync(chainDir);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue;
      const address = name.slice(0, -'.json'.length);
      if (SAFE_SEGMENT.test(address)) out.push({ path: join(chainDir, name), chain, address });
    }
  }
  return out;
}

/** The two fields the cheap checks need, without trusting the rest of the file. */
function peek(text: string): { generatedAt?: string; verdict?: string } {
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== 'object' || raw === null) return {};
    const file = raw as Record<string, unknown>;
    return {
      ...(typeof file.generatedAt === 'string' ? { generatedAt: file.generatedAt } : {}),
      ...(typeof file.verdict === 'string' ? { verdict: file.verdict } : {}),
    };
  } catch {
    return {};
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The pipeline's stage 6b for a handful of alerts: deliver through the
 * configured channels (remote ones stay quiet in a dry run), then persist
 * with what each channel answered. A failure is recorded, never thrown.
 */
export async function deliverAndSaveAlerts(
  alerts: Alert[],
  ctx: {
    app: AppConfig;
    deps: PipelineDeps;
    store: ProvenanceStore;
    log: Logger;
    errors: { source: string; error: string }[];
  },
): Promise<void> {
  if (alerts.length === 0) return;
  const { app, deps, store, log, errors } = ctx;
  const sinks = selectSinks(deps.createSinks(app, log), app.pipeline.dryRun);
  let deliveries = new Map<string, DeliveryResult[]>();
  try {
    deliveries = await deps.dispatchAlerts(alerts, sinks, log);
  } catch (error) {
    errors.push({ source: 'alerts', error: errorMessage(error) });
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

interface Ready {
  tokenId: string;
  snapshot: TokenSnapshot;
  chain: ChainAnalysis | undefined;
  report: ProvenanceReport;
}

export async function runIngest(
  app: AppConfig,
  logger: Logger,
  deps: PipelineDeps,
  options: IngestOptions,
): Promise<IngestResult> {
  const log = logger.child('ingest');
  const now = options.now ?? new Date();
  const startedMs = Date.now();
  const stats = emptyIngestStats();
  const errors: IngestResult['errors'] = [];
  const parse = deps.parseRoutineReport;
  if (!parse) throw new Error('this build has no routine report parser');

  const store = deps.createStore(app);
  try {
    await store.migrate();
    const files = listReportFiles(options.dir);
    stats.files = files.length;

    // ---- Read: decide what is worth writing, touching nothing yet ------------
    const ready: Ready[] = [];
    for (const file of files) {
      const chainName = normalizeChain(file.chain);
      const tokenId = makeTokenId(chainName, file.address);
      try {
        if (chainName === 'unknown') {
          stats.invalid += 1;
          errors.push({ source: INGEST_SOURCE, error: `${file.path}: unknown chain` });
          continue;
        }
        if (statSync(file.path).size > MAX_FILE_BYTES) {
          stats.invalid += 1;
          errors.push({ source: INGEST_SOURCE, error: `${tokenId}: file larger than ${MAX_FILE_BYTES} bytes` });
          continue;
        }
        const text = readFileSync(file.path, 'utf8');
        const head = peek(text);
        const generatedMs = head.generatedAt ? Date.parse(head.generatedAt) : Number.NaN;

        if (head.verdict === 'skip') {
          stats.skipped += 1;
          continue;
        }
        if (
          options.sinceHours !== undefined &&
          Number.isFinite(generatedMs) &&
          now.getTime() - generatedMs > options.sinceHours * 3_600_000
        ) {
          stats.stale += 1;
          continue;
        }
        // Already in the database at or after this file's time: nothing new.
        const prior = await store.latestProvenance(tokenId);
        if (prior && Number.isFinite(generatedMs) && Date.parse(prior.generatedAt) >= generatedMs) {
          stats.alreadyIngested += 1;
          continue;
        }
        const snapshot = await store.latestSnapshot(tokenId);
        if (!snapshot) {
          stats.noSnapshot += 1;
          log.info('no stored snapshot for a report file; skipped', { tokenId });
          continue;
        }
        const load = parse(text, snapshot, { maxAgeHours: app.pipeline.reanalyseAfterHours, now });
        if (load.kind === 'report') {
          const chain = (await store.latestChainAnalysis(tokenId)) ?? undefined;
          ready.push({ tokenId, snapshot, chain, report: load.report });
        } else if (load.kind === 'skip') stats.skipped += 1;
        else if (load.kind === 'stale') stats.stale += 1;
        else if (load.kind === 'invalid') {
          stats.invalid += 1;
          errors.push({ source: INGEST_SOURCE, error: `${tokenId}: ${load.issues.slice(0, 2).join('; ')}` });
          log.warn('invalid report file', { tokenId, issues: load.issues.slice(0, 2) });
        }
      } catch (error) {
        errors.push({ source: INGEST_SOURCE, error: `${tokenId}: ${errorMessage(error)}` });
        log.error('could not check a report file', { tokenId, error: errorMessage(error) });
      }
    }

    log.info('report files checked', { files: stats.files, ready: ready.length });
    if (ready.length === 0) return { stats, errors };

    // ---- Write: one run for the pass -----------------------------------------
    const id = options.runId ?? newRunId(now);
    const startedAt = (await store.startRun(id)).startedAt;
    const alerts: Alert[] = [];
    let status: RunStatus = 'failed';
    let fatal: string | undefined;
    const runStats: RunStats = {
      discovered: 0,
      afterFilter: 0,
      analysed: 0,
      reused: 0,
      alertsFired: 0,
      llmCostUsd: 0,
      sourceErrors: errors,
      lane: 'ingest',
      ingest: stats,
    };
    try {
      for (const item of ready) {
        const tokenLog = log.child(item.snapshot.symbol || item.tokenId);
        try {
          // Strictly prior scores, fetched before this one lands.
          const history = await store.scoreHistory(item.tokenId).catch(() => []);
          const score = deps.scoreToken(
            { snapshot: item.snapshot, chain: item.chain, provenance: item.report },
            app.scoring,
          );
          await store.saveSnapshot(id, { ...item.snapshot, capturedAt: nowIso() });
          if (item.chain) await store.saveChainAnalysis(id, item.chain);
          await store.saveProvenance(id, item.report);
          await store.saveScore(id, score);
          alerts.push(
            ...deps.createAlerts(
              id,
              { snapshot: item.snapshot, chain: item.chain, provenance: item.report, score, config: app, history },
              deps.defaultRules,
            ),
          );
          stats.ingested.push(item.tokenId);
          runStats.analysed += 1;
          tokenLog.info('routine report ingested', { score: score.total, tier: score.tier });
        } catch (error) {
          errors.push({ source: `token:${item.tokenId}`, error: errorMessage(error) });
          tokenLog.error('could not ingest', { error: errorMessage(error) });
        }
      }

      runStats.alertsFired = alerts.length;
      await deliverAndSaveAlerts(alerts, { app, deps, store, log, errors });
      status = stats.ingested.length === 0 ? 'failed' : errors.length > 0 ? 'partial' : 'ok';
    } catch (error) {
      fatal = errorMessage(error);
      log.error('ingest failed', { error: fatal });
    } finally {
      runStats.durationMs = Date.now() - startedMs;
      await store
        .finishRun(id, status, runStats, fatal)
        .catch((error) => log.error('failed to finish run', { error: errorMessage(error) }));
    }
    const record: RunRecord = { id, startedAt, finishedAt: nowIso(), status, stats: runStats };
    if (fatal) record.error = fatal;
    return { record, stats, errors };
  } finally {
    await store.close().catch(() => undefined);
  }
}
