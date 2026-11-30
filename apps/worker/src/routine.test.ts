import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { silentLogger, type RunRecord } from '@provenance/core';
import { loadRoutineReport, routinePayloadText, routineToken, type FireResult } from '@provenance/research';
import { runPipeline } from './pipeline';
import { lastDispatches, routineAction } from './routine';
import { FakeStore, makeConfig, makeHarness, makeSnapshot } from './test-fakes';

const RUN = 'run_routine';

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

function reportFile(tokenId: string, verdict: 'report' | 'skip' = 'report'): string {
  return JSON.stringify({
    schemaVersion: 1,
    tokenId,
    generatedAt: hoursAgo(1),
    verdict,
    reason: verdict === 'skip' ? 'nothing behind the name' : undefined,
    report:
      verdict === 'report'
        ? {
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
          }
        : undefined,
  });
}

function setup(mode: 'routine' | 'routine-then-api', files: Record<string, string> = {}, store = new FakeStore()) {
  const dir = mkdtempSync(join(tmpdir(), 'reports-'));
  for (const [tokenId, text] of Object.entries(files)) {
    const [chain, address] = tokenId.split(':') as [string, string];
    mkdirSync(join(dir, chain), { recursive: true });
    writeFileSync(join(dir, chain, `${address}.json`), text);
  }
  const fired: string[] = [];
  const harness = makeHarness({ store, snapshots: [makeSnapshot('solana:aaa'), makeSnapshot('solana:bbb')] });
  let fireResult: FireResult = { ok: true, status: 200, sessionUrl: 'https://claude.ai/code/s1' };
  harness.deps.loadRoutineReport = loadRoutineReport;
  harness.deps.routineToken = routineToken;
  harness.deps.routinePayloadText = routinePayloadText;
  harness.deps.fireRoutine = async (_config, text) => {
    fired.push(text);
    return fireResult;
  };
  const app = makeConfig({
    routine: { mode, reportsDir: dir, graceHours: 6, triggerUrl: 'https://example.test/fire', triggerToken: 't' },
  });
  return { harness, app, fired, store, failFire: (r: FireResult) => (fireResult = r) };
}

describe('routineAction', () => {
  const cfg = { mode: 'routine-then-api' as const, graceHours: 6 };
  const now = new Date();

  test('uses a report, honours a skip', () => {
    expect(routineAction({ kind: 'skip', reason: '', generatedAt: hoursAgo(1) }, undefined, cfg, now)).toBe('skip');
  });

  test('new token is dispatched; inside the grace window it waits', () => {
    expect(routineAction({ kind: 'missing' }, undefined, cfg, now)).toBe('dispatch');
    expect(routineAction({ kind: 'missing' }, { at: hoursAgo(2), ok: true }, cfg, now)).toBe('wait');
  });

  test('a failed trigger or an expired grace window falls back to the API only in routine-then-api', () => {
    expect(routineAction({ kind: 'missing' }, { at: hoursAgo(1), ok: false }, cfg, now)).toBe('api');
    expect(routineAction({ kind: 'missing' }, { at: hoursAgo(8), ok: true }, cfg, now)).toBe('api');
    expect(routineAction({ kind: 'missing' }, { at: hoursAgo(8), ok: true }, { ...cfg, mode: 'routine' }, now)).toBe(
      'dispatch',
    );
  });

  test('a stale file that answered the last dispatch is re-dispatched, not paid for', () => {
    const stale = { kind: 'stale' as const, generatedAt: hoursAgo(80) };
    expect(routineAction(stale, { at: hoursAgo(90), ok: true }, cfg, now)).toBe('dispatch');
  });

  test('lastDispatches keeps the latest record per token and ignores the current run', () => {
    const run = (id: string, at: string, ok: boolean, ids: string[]): RunRecord => ({
      id,
      startedAt: at,
      status: 'ok',
      stats: {
        discovered: 0, afterFilter: 0, analysed: 0, reused: 0, alertsFired: 0, llmCostUsd: 0, sourceErrors: [],
        routine: { loaded: 0, skipped: 0, waiting: 0, fellBack: 0, invalid: 0, dispatched: ids, dispatchOk: ok },
      },
    });
    const map = lastDispatches(
      [run('a', hoursAgo(10), true, ['x']), run('b', hoursAgo(2), false, ['x']), run('cur', hoursAgo(0), true, ['x'])],
      'cur',
    );
    expect(map.get('x')?.ok).toBe(false);
  });
});

describe('runPipeline with the research routine', () => {
  test('loads a committed report, dispatches the rest once, pays for nothing', async () => {
    const { harness, app, fired, store } = setup('routine', { 'solana:aaa': reportFile('solana:aaa') });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });

    expect(harness.researchCalls).toEqual([]);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain('solana:bbb');
    expect(fired[0]).not.toContain('solana:aaa');
    expect(record.stats.routine).toMatchObject({ loaded: 1, dispatched: ['solana:bbb'], dispatchOk: true });
    expect(record.stats.llmCostUsd).toBe(0);
    expect(store.calls).toContain('saveProvenance');
  });

  test('a skip file is neither dispatched nor researched', async () => {
    const { harness, app, fired } = setup('routine-then-api', {
      'solana:aaa': reportFile('solana:aaa', 'skip'),
      'solana:bbb': reportFile('solana:bbb', 'skip'),
    });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN });
    expect(fired).toHaveLength(0);
    expect(harness.researchCalls).toEqual([]);
    expect(record.stats.routine?.skipped).toBe(2);
  });

  test('a failed trigger is recorded, and the next run falls back to the API', async () => {
    const store = new FakeStore();
    const first = setup('routine-then-api', {}, store);
    first.failFire({ ok: false, status: 503, error: 'HTTP 503' });
    const r1 = await runPipeline(first.app, silentLogger, first.harness.deps, { runId: 'r1' });
    expect(r1.stats.routine?.dispatchOk).toBe(false);
    expect(r1.stats.sourceErrors.some((e) => e.source === 'routine')).toBe(true);
    expect(first.harness.researchCalls).toEqual([]);

    const second = setup('routine-then-api', {}, store);
    const r2 = await runPipeline(second.app, silentLogger, second.harness.deps, { runId: 'r2' });
    expect(second.harness.researchCalls.sort()).toEqual(['solana:aaa', 'solana:bbb']);
    expect(r2.stats.routine?.fellBack).toBe(2);
  });

  test('--no-llm loads files but fires nothing', async () => {
    const { harness, app, fired } = setup('routine');
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, skipLlm: true });
    expect(fired).toHaveLength(0);
    expect(record.stats.routine?.dispatched).toEqual([]);
  });

  test('api mode leaves the pipeline exactly as before', async () => {
    const { harness } = setup('routine');
    const record = await runPipeline(makeConfig(), silentLogger, harness.deps, { runId: RUN });
    expect(record.stats.routine).toBeUndefined();
    expect(harness.researchCalls.sort()).toEqual(['solana:aaa', 'solana:bbb']);
  });
});
