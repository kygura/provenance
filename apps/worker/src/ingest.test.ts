import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { silentLogger } from '@provenance/core';
import { parseRoutineReport } from '@provenance/research';
import { isFullRun } from './cadence';
import { listReportFiles, runIngest } from './ingest';
import {
  FakeStore,
  makeAlert,
  makeChainAnalysis,
  makeConfig,
  makeHarness,
  makeReport,
  makeScore,
  makeSnapshot,
} from './test-fakes';

const RUN = 'run_ingest';

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

function fileText(tokenId: string, opts: { generatedAt?: string; verdict?: 'report' | 'skip' } = {}): string {
  const verdict = opts.verdict ?? 'report';
  return JSON.stringify({
    schemaVersion: 1,
    tokenId,
    generatedAt: opts.generatedAt ?? hoursAgo(1),
    verdict,
    ...(verdict === 'skip' ? { reason: 'nothing behind the name' } : {}),
    ...(verdict === 'report'
      ? {
          report: {
            anchor: { verdict: 'anchored', type: 'historical-meme', subject: 's', summary: 's', confidence: 'medium' },
            memeName: 'Test',
            narrativeCluster: 'dog',
            originSummary: 'x',
            lineage: [],
            priorCycles: [],
            recycleVerdict: 'unclear',
            recycleGeneration: 0,
            memeticDurability: 50,
            culturalReach: 50,
            authenticityScore: 50,
            speculativeSetup: 'Description only.',
            risks: [],
            confidence: 0.6,
            evidence: [],
          },
        }
      : {}),
  });
}

function setup(files: Record<string, string>, seed: (store: FakeStore) => void = () => undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'ingest-'));
  for (const [tokenId, text] of Object.entries(files)) {
    const cut = tokenId.indexOf(':');
    const chain = tokenId.slice(0, cut);
    const address = tokenId.slice(cut + 1);
    mkdirSync(join(dir, chain), { recursive: true });
    writeFileSync(join(dir, chain, `${address}.json`), text);
  }
  const store = new FakeStore();
  seed(store);
  const harness = makeHarness({
    store,
    createAlerts: (runId, input) => [makeAlert(runId, input.snapshot.tokenId, 'high-score')],
  });
  harness.deps.parseRoutineReport = parseRoutineReport;
  return { dir, store, harness, app: makeConfig() };
}

const seeded = (...ids: string[]) => (store: FakeStore) => {
  for (const id of ids) {
    store.snapshots.push(makeSnapshot(id, { capturedAt: hoursAgo(3) }));
    store.chainAnalyses.push(makeChainAnalysis(id));
  }
};

describe('runIngest', () => {
  test('a report for a token with a stored snapshot is scored, alerted and saved under an ingest run', async () => {
    const { dir, store, harness, app } = setup({ 'solana:aaa': fileText('solana:aaa') }, seeded('solana:aaa'));
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });

    expect(result.stats).toMatchObject({ files: 1, ingested: ['solana:aaa'], invalid: 0, noSnapshot: 0 });
    expect(result.record).toMatchObject({ id: RUN, status: 'ok' });
    expect(result.record?.stats).toMatchObject({ lane: 'ingest', analysed: 1, alertsFired: 1, llmCostUsd: 0 });

    const saved = store.reports.find((r) => r.tokenId === 'solana:aaa');
    expect(saved?.model).toBe('claude-code-routine');
    expect(store.scores.map((s) => s.tokenId)).toEqual(['solana:aaa']);
    expect(harness.stages).toContain('score:solana:aaa');
    expect(harness.stages).toContain('alerts:solana:aaa');
    // The dashboard opens a dossier through the run that holds the snapshot: a copy goes in, newest.
    expect(store.snapshots).toHaveLength(2);
    expect(store.chainAnalyses).toHaveLength(2);
    const [original, copy] = store.snapshots;
    expect(Date.parse(copy!.capturedAt)).toBeGreaterThan(Date.parse(original!.capturedAt));
    // Alerts are stored like the pipeline's.
    expect(store.alerts.map((a) => a.alert.rule)).toEqual(['high-score']);
    expect(harness.dispatched).toHaveLength(1);
  });

  test('the ingest run is not a full run', async () => {
    const { dir, harness, app } = setup({ 'solana:aaa': fileText('solana:aaa') }, seeded('solana:aaa'));
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(result.record).toBeDefined();
    expect(isFullRun(result.record!)).toBe(false);
  });

  test('history passed to the rules is strictly prior', async () => {
    const seen: number[] = [];
    const { dir, store, app } = setup({ 'solana:aaa': fileText('solana:aaa') }, seeded('solana:aaa'));
    store.priorScores.set('solana:aaa', [makeScore('solana:aaa')]);
    const harness = makeHarness({
      store,
      createAlerts: (_runId, input) => {
        seen.push(input.history?.length ?? -1);
        return [];
      },
    });
    harness.deps.parseRoutineReport = parseRoutineReport;
    await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(seen).toEqual([1]);
  });

  test('a file older than the reuse window is stale: nothing written, no run row', async () => {
    const { dir, store, harness, app } = setup(
      { 'solana:aaa': fileText('solana:aaa', { generatedAt: hoursAgo(100) }) },
      seeded('solana:aaa'),
    );
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(result.stats.stale).toBe(1);
    expect(result.stats.ingested).toEqual([]);
    expect(result.record).toBeUndefined();
    expect(store.runs.size).toBe(0);
    expect(store.reports).toHaveLength(0);
  });

  test('--since-hours skips older files before any lookup', async () => {
    const { dir, store, harness, app } = setup(
      { 'solana:aaa': fileText('solana:aaa', { generatedAt: hoursAgo(10) }) },
      seeded('solana:aaa'),
    );
    const result = await runIngest(app, silentLogger, harness.deps, { dir, sinceHours: 5 });
    expect(result.stats.stale).toBe(1);
    expect(store.calls).not.toContain('latestProvenance');
    expect(store.runs.size).toBe(0);
  });

  test('a token with no stored snapshot is logged and skipped', async () => {
    const { dir, store, harness, app } = setup({ 'solana:aaa': fileText('solana:aaa') });
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(result.stats.noSnapshot).toBe(1);
    expect(result.record).toBeUndefined();
    expect(store.reports).toHaveLength(0);
    expect(store.runs.size).toBe(0);
  });

  test('a file whose token already has a report at or after its time is not ingested again', async () => {
    const generatedAt = hoursAgo(2);
    const { dir, store, harness, app } = setup({ 'solana:aaa': fileText('solana:aaa', { generatedAt }) }, (s) => {
      seeded('solana:aaa')(s);
      s.priorReports.set('solana:aaa', makeReport('solana:aaa', { generatedAt }));
    });
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(result.stats.alreadyIngested).toBe(1);
    expect(result.record).toBeUndefined();
    expect(store.runs.size).toBe(0);
    expect(store.scores).toHaveLength(0);
  });

  test('a newer file replaces an older stored report', async () => {
    const { dir, store, harness, app } = setup({ 'solana:aaa': fileText('solana:aaa', { generatedAt: hoursAgo(1) }) }, (s) => {
      seeded('solana:aaa')(s);
      s.priorReports.set('solana:aaa', makeReport('solana:aaa', { generatedAt: hoursAgo(20) }));
    });
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(result.stats.ingested).toEqual(['solana:aaa']);
    expect(store.reports).toHaveLength(1);
  });

  test('a skip file is a no-op', async () => {
    const { dir, store, harness, app } = setup(
      { 'solana:aaa': fileText('solana:aaa', { verdict: 'skip' }) },
      seeded('solana:aaa'),
    );
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(result.stats.skipped).toBe(1);
    expect(result.record).toBeUndefined();
    expect(store.runs.size).toBe(0);
  });

  test('an invalid file is counted and reported, not saved; the good one beside it is', async () => {
    const { dir, store, harness, app } = setup(
      { 'solana:aaa': '{ not json', 'solana:bbb': fileText('solana:bbb') },
      seeded('solana:aaa', 'solana:bbb'),
    );
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(result.stats).toMatchObject({ invalid: 1, ingested: ['solana:bbb'] });
    expect(result.errors.some((e) => e.error.includes('solana:aaa'))).toBe(true);
    expect(result.record?.status).toBe('partial');
    expect(store.reports.map((r) => r.tokenId)).toEqual(['solana:bbb']);
  });

  test('one token failing to write does not stop the others', async () => {
    const { dir, store, harness, app } = setup(
      { 'solana:aaa': fileText('solana:aaa'), 'solana:bbb': fileText('solana:bbb') },
      seeded('solana:aaa', 'solana:bbb'),
    );
    let calls = 0;
    harness.deps.scoreToken = (input) => {
      calls += 1;
      if (input.snapshot.tokenId === 'solana:aaa') throw new Error('scorer broke');
      return { tokenId: input.snapshot.tokenId, total: 70, tier: 'A', components: { recycling: 0, memetic: 0, distribution: 0, liquidity: 0, momentum: 0, authenticity: 0 }, penalties: [], computedAt: new Date().toISOString() };
    };
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(calls).toBe(2);
    expect(result.stats.ingested).toEqual(['solana:bbb']);
    expect(result.record?.status).toBe('partial');
    expect(store.reports.map((r) => r.tokenId)).toEqual(['solana:bbb']);
  });

  test('an EVM file named in checksum case finds the lowercased stored token', async () => {
    const address = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
    const stored = `ethereum:${address.toLowerCase()}`;
    const { dir, store, harness, app } = setup({ [`ethereum:${address}`]: fileText(`ethereum:${address}`) }, seeded(stored));
    const result = await runIngest(app, silentLogger, harness.deps, { dir, runId: RUN });
    expect(result.stats.ingested).toEqual([stored]);
    expect(store.reports[0]?.tokenId).toBe(stored);
  });

  test('a missing or empty directory is a no-op', async () => {
    const { harness, app } = setup({});
    const result = await runIngest(app, silentLogger, harness.deps, { dir: join(tmpdir(), 'no-such-dir-xyz') });
    expect(result.stats.files).toBe(0);
    expect(result.record).toBeUndefined();
  });
});

describe('listReportFiles', () => {
  test('lists chain/address.json and ignores other names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'list-'));
    mkdirSync(join(dir, 'solana'));
    mkdirSync(join(dir, 'bad chain'));
    writeFileSync(join(dir, 'solana', 'aaa.json'), '{}');
    writeFileSync(join(dir, 'solana', 'notes.txt'), '');
    writeFileSync(join(dir, 'solana', 'a b.json'), '{}');
    writeFileSync(join(dir, 'bad chain', 'x.json'), '{}');
    writeFileSync(join(dir, 'README.md'), '');
    expect(listReportFiles(dir).map((f) => `${f.chain}/${f.address}`)).toEqual(['solana/aaa']);
  });
});
