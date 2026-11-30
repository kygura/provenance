import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, silentLogger, type RoutineMode, type RunRecord } from '@provenance/core';
import { loadRoutineReport, routinePayloadText, routineToken, type FireResult } from '@provenance/research';
import { runPipeline } from './pipeline';
import { lastDispatches, overflowToRoutine, routineAction, type RoutineBatch } from './routine';
import {
  FakeStore,
  type HarnessOptions,
  makeConfig,
  makeHarness,
  makeLaunchSnapshot,
  makeReport,
  makeSnapshot,
} from './test-fakes';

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

/** A research result whose call failed, the shape the API path hands back (no verdict, `anchor.failed` set). */
function failedReport(tokenId: string) {
  return makeReport(tokenId, {
    anchor: { verdict: 'unclear', type: 'none', subject: '', summary: '', confidence: 'low', failed: 'HTTP 529: overloaded' },
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  });
}

function setup(
  mode: Exclude<RoutineMode, 'api'>,
  files: Record<string, string> = {},
  store = new FakeStore(),
  extra: { harness?: HarnessOptions; maxCostUsdPerRun?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'reports-'));
  for (const [tokenId, text] of Object.entries(files)) {
    const [chain, address] = tokenId.split(':') as [string, string];
    mkdirSync(join(dir, chain), { recursive: true });
    writeFileSync(join(dir, chain, `${address}.json`), text);
  }
  const fired: string[] = [];
  const harness = makeHarness({
    store,
    snapshots: [makeSnapshot('solana:aaa'), makeSnapshot('solana:bbb')],
    ...extra.harness,
  });
  let fireResult: FireResult = { ok: true, status: 200, sessionUrl: 'https://claude.ai/code/s1' };
  harness.deps.loadRoutineReport = loadRoutineReport;
  harness.deps.routineToken = routineToken;
  harness.deps.routinePayloadText = routinePayloadText;
  harness.deps.fireRoutine = async (_config, text) => {
    fired.push(text);
    return fireResult;
  };
  const base = makeConfig();
  const app = makeConfig({
    routine: { mode, reportsDir: dir, graceHours: 6, triggerUrl: 'https://example.test/fire', triggerToken: 't' },
    ...(extra.maxCostUsdPerRun !== undefined ? { llm: { ...base.llm, maxCostUsdPerRun: extra.maxCostUsdPerRun } } : {}),
  });
  return { harness, app, fired, store, dir, failFire: (r: FireResult) => (fireResult = r) };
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

  test('api-then-routine uses a file, honours a skip and waits on a dispatch in flight; otherwise the API goes first', () => {
    const first = { ...cfg, mode: 'api-then-routine' as const };
    expect(routineAction({ kind: 'missing' }, undefined, first, now)).toBe('api');
    expect(routineAction({ kind: 'skip', reason: '', generatedAt: hoursAgo(1) }, undefined, first, now)).toBe('skip');
    expect(routineAction({ kind: 'missing' }, { at: hoursAgo(2), ok: true }, first, now)).toBe('wait');
    // Dispatch failed or the grace window passed: the API gets another go (and may overflow again).
    expect(routineAction({ kind: 'missing' }, { at: hoursAgo(1), ok: false }, first, now)).toBe('api');
    expect(routineAction({ kind: 'missing' }, { at: hoursAgo(8), ok: true }, first, now)).toBe('api');
  });

  test('overflowToRoutine queues once, counts, and only in api-then-routine', () => {
    const batch = (): RoutineBatch => ({
      stats: { loaded: 0, skipped: 0, waiting: 0, fellBack: 0, invalid: 0, dispatched: [] },
      toDispatch: [],
      dispatches: new Map(),
    });
    const token = () => ({ tokenId: 'solana:aaa', chain: 'solana', address: 'aaa', symbol: 'A', name: 'A', metrics: {} });
    const b = batch();
    expect(overflowToRoutine(b, { mode: 'api-then-routine' }, token)).toBe(true);
    expect(overflowToRoutine(b, { mode: 'api-then-routine' }, token)).toBe(true);
    expect(b.toDispatch).toHaveLength(1);
    expect(b.stats.overflow).toBe(1);
    for (const mode of ['api', 'routine', 'routine-then-api'] as const) {
      const other = batch();
      expect(overflowToRoutine(other, { mode }, token)).toBe(false);
      expect(other.toDispatch).toHaveLength(0);
    }
    expect(overflowToRoutine(undefined, { mode: 'api-then-routine' }, token)).toBe(false);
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

describe('RESEARCH_MODE resolution', () => {
  const trigger = { ROUTINE_TRIGGER_URL: 'https://example.test/fire', ROUTINE_TRIGGER_TOKEN: 't' };

  test('unset, blank or unknown means api-then-routine once the trigger exists', () => {
    for (const mode of [undefined, '', '  ', 'bogus']) {
      expect(loadConfig({ ...trigger, RESEARCH_MODE: mode }).routine.mode).toBe('api-then-routine');
    }
  });

  test('every named mode resolves, in any case', () => {
    for (const mode of ['api-then-routine', 'api', 'routine', 'routine-then-api'] as const) {
      expect(loadConfig({ ...trigger, RESEARCH_MODE: mode }).routine.mode).toBe(mode);
    }
    expect(loadConfig({ ...trigger, RESEARCH_MODE: ' Routine-Then-API ' }).routine.mode).toBe('routine-then-api');
  });

  test('without the URL or the token it is api, and says what was asked for', () => {
    expect(loadConfig({}).routine).toMatchObject({ mode: 'api', requestedMode: 'api-then-routine' });
    expect(loadConfig({ ROUTINE_TRIGGER_URL: 'https://example.test/fire' }).routine.mode).toBe('api');
    expect(loadConfig({ ROUTINE_TRIGGER_TOKEN: 't', RESEARCH_MODE: 'routine' }).routine.mode).toBe('api');
    expect(loadConfig({ RESEARCH_MODE: 'routine-then-api' }).routine).toMatchObject({
      mode: 'api',
      requestedMode: 'routine-then-api',
    });
  });

  test('an explicit api stays api even with the trigger set', () => {
    expect(loadConfig({ ...trigger, RESEARCH_MODE: 'api' }).routine).toMatchObject({ mode: 'api', requestedMode: 'api' });
  });
});

describe('api-then-routine in the full run', () => {
  test('researches inline and fires nothing while the API can do the work', async () => {
    const { harness, app, fired } = setup('api-then-routine');
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.researchCalls.sort()).toEqual(['solana:aaa', 'solana:bbb']);
    expect(fired).toHaveLength(0);
    expect(record.stats.routine?.overflow).toBeUndefined();
    expect(record.stats.routine?.fellBack).toBe(0);
    expect(record.stats.routine?.dispatched).toEqual([]);
  });

  test('a zero budget sends every token to the routine instead of leaving it market-only', async () => {
    const { harness, app, fired } = setup('api-then-routine', {}, new FakeStore(), { maxCostUsdPerRun: 0 });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.researchCalls).toEqual([]);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain('solana:aaa');
    expect(fired[0]).toContain('solana:bbb');
    expect(record.stats.routine).toMatchObject({ overflow: 2, dispatchOk: true });
    expect(record.stats.routine?.dispatched.sort()).toEqual(['solana:aaa', 'solana:bbb']);
  });

  test('the ceiling reached mid-run: the first token is paid for, the rest overflow', async () => {
    const { harness, app, fired } = setup('api-then-routine', {}, new FakeStore(), {
      maxCostUsdPerRun: 0.05,
      harness: { costPerReport: 0.1 },
    });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.researchCalls).toHaveLength(1);
    expect(fired).toHaveLength(1);
    expect(record.stats.routine?.overflow).toBe(1);
    expect(record.stats.routine?.dispatched).toHaveLength(1);
    expect(record.stats.routine?.dispatched).not.toContain(harness.researchCalls[0]);
  });

  test('a failed research call overflows that token only', async () => {
    const { harness, app, fired } = setup('api-then-routine', {}, new FakeStore(), {
      harness: {
        research: async (snapshot) => (snapshot.tokenId === 'solana:aaa' ? failedReport('solana:aaa') : makeReport('solana:bbb')),
      },
    });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(record.stats.routine?.dispatched).toEqual(['solana:aaa']);
    expect(record.stats.routine?.overflow).toBe(1);
    expect(fired[0]).toContain('solana:aaa');
    expect(fired[0]).not.toContain('solana:bbb');
    // The failed one is not saved as a report; the other is.
    expect(harness.store.reports.map((r) => r.tokenId)).toEqual(['solana:bbb']);
  });

  test('a provider that refuses (no credits) closes the budget: the rest overflow too', async () => {
    const { harness, app, fired } = setup('api-then-routine', {}, new FakeStore(), {
      harness: {
        research: async (snapshot) =>
          makeReport(snapshot.tokenId, {
            anchor: { verdict: 'unclear', type: 'none', subject: '', summary: '', confidence: 'low', failed: 'anthropic HTTP 402: credit balance is too low' },
          }),
      },
    });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.researchCalls).toHaveLength(1);
    expect(record.stats.routine?.overflow).toBe(2);
    expect(fired[0]).toContain('solana:aaa');
    expect(fired[0]).toContain('solana:bbb');
  });

  test('an unavailable researcher (no key) overflows every token', async () => {
    const { harness, app, fired } = setup('api-then-routine', {}, new FakeStore(), {
      harness: {
        createResearcher: () => {
          throw new Error('no key');
        },
      },
    });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(record.stats.routine?.overflow).toBe(2);
    expect(fired).toHaveLength(1);
  });

  test('a fresh file is still loaded and a dispatch in flight is waited on: nothing paid, nothing re-sent', async () => {
    const store = new FakeStore();
    store.runs.set('earlier', {
      id: 'earlier',
      startedAt: hoursAgo(1),
      status: 'ok',
      stats: {
        discovered: 0, afterFilter: 0, analysed: 0, reused: 0, alertsFired: 0, llmCostUsd: 0, sourceErrors: [],
        routine: { loaded: 0, skipped: 0, waiting: 0, fellBack: 0, invalid: 0, dispatched: ['solana:bbb'], dispatchOk: true },
      },
    });
    const { harness, app, fired } = setup('api-then-routine', { 'solana:aaa': reportFile('solana:aaa') }, store, {
      maxCostUsdPerRun: 0,
    });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.researchCalls).toEqual([]);
    expect(fired).toHaveLength(0);
    expect(record.stats.routine).toMatchObject({ loaded: 1, waiting: 1, dispatched: [] });
    expect(record.stats.routine?.overflow).toBeUndefined();
  });

  test('a fresh DB report is reused: no API call, no overflow', async () => {
    const store = new FakeStore();
    store.priorReports.set('solana:aaa', makeReport('solana:aaa'));
    store.priorReports.set('solana:bbb', makeReport('solana:bbb'));
    const { harness, app, fired } = setup('api-then-routine', {}, store, { maxCostUsdPerRun: 0 });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.researchCalls).toEqual([]);
    expect(fired).toHaveLength(0);
    expect(record.stats.reused).toBe(2);
  });

  test('--no-llm leaves tokens market-only and fires nothing', async () => {
    const { harness, app, fired } = setup('api-then-routine');
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, skipLlm: true });
    expect(fired).toHaveLength(0);
    expect(record.stats.routine?.overflow).toBeUndefined();
  });

  test('a dry run queues the overflow but does not fire', async () => {
    const { harness, app, fired } = setup('api-then-routine', {}, new FakeStore(), { maxCostUsdPerRun: 0 });
    const dry = { ...app, pipeline: { ...app.pipeline, dryRun: true } };
    const record = await runPipeline(dry, silentLogger, harness.deps, { runId: RUN });
    expect(fired).toHaveLength(0);
    expect(record.stats.routine?.dispatched).toEqual([]);
  });

  test('routine-then-api keeps its semantics: budget exhausted after a failed dispatch stays market-only', async () => {
    const store = new FakeStore();
    store.runs.set('earlier', {
      id: 'earlier',
      startedAt: hoursAgo(1),
      status: 'ok',
      stats: {
        discovered: 0, afterFilter: 0, analysed: 0, reused: 0, alertsFired: 0, llmCostUsd: 0, sourceErrors: [],
        routine: { loaded: 0, skipped: 0, waiting: 0, fellBack: 0, invalid: 0, dispatched: ['solana:aaa', 'solana:bbb'], dispatchOk: false },
      },
    });
    const { harness, app, fired } = setup('routine-then-api', {}, store, { maxCostUsdPerRun: 0 });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.researchCalls).toEqual([]);
    expect(fired).toHaveLength(0);
    expect(record.stats.routine?.overflow).toBeUndefined();
    expect(record.stats.routine?.fellBack).toBe(2);
  });
});

describe('the launch lane with the research routine', () => {
  function launchSetup(
    mode: RoutineMode,
    store = new FakeStore(),
    ids = ['ethereum:0xlaunch'],
    extra: { harness?: HarnessOptions; maxCostUsdPerRun?: number } = {},
  ) {
    const { harness, app, fired } = setup(mode === 'api' ? 'routine' : mode, {}, store, {
      ...(extra.maxCostUsdPerRun !== undefined ? { maxCostUsdPerRun: extra.maxCostUsdPerRun } : {}),
    });
    const launches = makeHarness({
      store,
      snapshots: ids.map((id) => makeLaunchSnapshot(id, { metrics: { liquidityUsd: 60_000 } })),
      ...extra.harness,
    });
    launches.deps.loadRoutineReport = harness.deps.loadRoutineReport;
    launches.deps.routineToken = harness.deps.routineToken;
    launches.deps.routinePayloadText = harness.deps.routinePayloadText;
    launches.deps.fireRoutine = harness.deps.fireRoutine;
    return { harness: launches, app: mode === 'api' ? makeConfig() : app, fired };
  }

  test('an anchored launch is sent to the routine, not researched inline; the fast check still runs', async () => {
    const { harness, app, fired } = launchSetup('routine-then-api');
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });

    expect(harness.stages).toContain('anchor:ethereum:0xlaunch');
    expect(harness.researchCalls).toEqual([]);
    const entry = harness.store.watch.get('ethereum:0xlaunch');
    expect(entry?.status).toBe('active');
    expect(entry?.researched).toBeUndefined();
    expect(record.stats.launches).toMatchObject({ catalogued: 1, researched: 0 });
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain('ethereum:0xlaunch');
    expect(record.stats.routine).toMatchObject({ dispatched: ['ethereum:0xlaunch'], dispatchOk: true });
  });

  test('a launch already in flight is not sent again', async () => {
    const store = new FakeStore();
    const first = launchSetup('routine', store);
    await runPipeline(first.app, silentLogger, first.harness.deps, { runId: 'l1' });
    // Same token surfacing as a new launch on a later run, inside the grace window.
    store.watch.clear();
    const second = launchSetup('routine', store);
    const record = await runPipeline(second.app, silentLogger, second.harness.deps, { runId: 'l2' });
    expect(second.fired).toHaveLength(0);
    expect(record.stats.routine?.dispatched).toEqual([]);
    expect(second.harness.researchCalls).toEqual([]);
  });

  test('an anchored launch whose dispatch never delivered falls back to inline API research', async () => {
    const store = new FakeStore();
    const first = launchSetup('routine-then-api', store);
    first.harness.deps.fireRoutine = async () => ({ ok: false, status: 503, error: 'HTTP 503' });
    await runPipeline(first.app, silentLogger, first.harness.deps, { runId: 'l1' });
    store.watch.clear();
    const second = launchSetup('routine-then-api', store);
    const record = await runPipeline(second.app, silentLogger, second.harness.deps, { runId: 'l2' });
    expect(second.harness.researchCalls).toEqual(['ethereum:0xlaunch']);
    expect(record.stats.launches?.researched).toBe(1);
    expect(record.stats.routine?.fellBack).toBe(1);
  });

  test('in api mode an anchored launch is still researched inline and nothing fires', async () => {
    const { harness, app, fired } = launchSetup('api');
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.researchCalls).toEqual(['ethereum:0xlaunch']);
    expect(harness.store.watch.get('ethereum:0xlaunch')?.researched).toBe(true);
    expect(record.stats.routine).toBeUndefined();
    expect(fired).toHaveLength(0);
  });

  test('a launches-only run fires once, for every anchored launch', async () => {
    const { harness, app, fired } = launchSetup('routine', new FakeStore(), ['ethereum:0xa', 'ethereum:0xb']);
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, lane: 'launches', concurrency: 1 });
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain('ethereum:0xa');
    expect(fired[0]).toContain('ethereum:0xb');
    expect(record.stats.routine?.dispatched.sort()).toEqual(['ethereum:0xa', 'ethereum:0xb']);
  });

  test('api-then-routine researches an anchored launch inline while the API can', async () => {
    const { harness, app, fired } = launchSetup('api-then-routine');
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.researchCalls).toEqual(['ethereum:0xlaunch']);
    expect(harness.store.watch.get('ethereum:0xlaunch')?.researched).toBe(true);
    expect(fired).toHaveLength(0);
    expect(record.stats.routine?.overflow).toBeUndefined();
    expect(record.stats.routine?.fellBack).toBe(0);
  });

  test('api-then-routine: the fast check spends the ceiling, so the deep research overflows to the routine', async () => {
    // The anchor check costs $0.01 in the fakes; a $0.01 ceiling is gone before the deep research.
    const { harness, app, fired } = launchSetup('api-then-routine', new FakeStore(), ['ethereum:0xlaunch'], {
      maxCostUsdPerRun: 0.01,
    });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.stages).toContain('anchor:ethereum:0xlaunch');
    expect(harness.researchCalls).toEqual([]);
    expect(harness.store.watch.get('ethereum:0xlaunch')?.status).toBe('active');
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain('ethereum:0xlaunch');
    expect(record.stats.routine).toMatchObject({ overflow: 1, dispatched: ['ethereum:0xlaunch'], dispatchOk: true });
  });

  test('api-then-routine: a failed deep research keeps the fast verdict and overflows to the routine', async () => {
    const { harness, app, fired } = launchSetup('api-then-routine', new FakeStore(), ['ethereum:0xlaunch'], {
      harness: { research: async () => failedReport('ethereum:0xlaunch') },
    });
    const record = await runPipeline(app, silentLogger, harness.deps, { runId: RUN, concurrency: 1 });
    expect(harness.store.watch.get('ethereum:0xlaunch')?.status).toBe('active');
    expect(harness.store.watch.get('ethereum:0xlaunch')?.researched).toBeUndefined();
    expect(fired).toHaveLength(1);
    expect(record.stats.routine).toMatchObject({ overflow: 1, dispatched: ['ethereum:0xlaunch'] });
  });

  test('api-then-routine: a launch already in flight is neither paid for nor sent again', async () => {
    const store = new FakeStore();
    const first = launchSetup('api-then-routine', store, ['ethereum:0xlaunch'], { maxCostUsdPerRun: 0.01 });
    await runPipeline(first.app, silentLogger, first.harness.deps, { runId: 'l1' });
    store.watch.clear();
    const second = launchSetup('api-then-routine', store);
    const record = await runPipeline(second.app, silentLogger, second.harness.deps, { runId: 'l2' });
    expect(second.fired).toHaveLength(0);
    expect(second.harness.researchCalls).toEqual([]);
    expect(record.stats.routine?.dispatched).toEqual([]);
  });

  test('--no-llm judges no launch, so nothing is queued or fired', async () => {
    const { harness, app, fired } = launchSetup('routine');
    await runPipeline(app, silentLogger, harness.deps, { runId: RUN, skipLlm: true });
    expect(fired).toHaveLength(0);
  });
});
