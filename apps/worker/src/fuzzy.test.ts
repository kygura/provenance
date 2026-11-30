import { describe, expect, test } from 'bun:test';
import { silentLogger, type RunRecord } from '@provenance/core';
import { filterSnapshots } from '@provenance/sources';
import type { TriageCandidate, TriageResult } from '@provenance/research';
import { recentRejections, runPipeline } from './pipeline';
import { FakeStore, makeConfig, makeHarness, makeSnapshot } from './test-fakes';

const GOOD = makeSnapshot('solana:good');
// Liquidity 20k against a 25k floor: inside the default 40% band.
const NEAR = makeSnapshot('solana:near', { metrics: { liquidityUsd: 20_000, volume24hUsd: 500_000 } });
// Liquidity 5k: far outside the band, a plain drop.
const FAR = makeSnapshot('solana:far', { metrics: { liquidityUsd: 5_000, volume24hUsd: 500_000 } });

type Verdicts = Record<string, boolean>;

/** Harness with the real filter and a scripted triage that records what it was shown. */
function setup(verdicts: Verdicts, options: { store?: FakeStore; cost?: number; snapshots?: typeof GOOD[] } = {}) {
  const harness = makeHarness({ store: options.store, snapshots: options.snapshots ?? [GOOD, NEAR, FAR] });
  harness.deps.filterSnapshots = (input, pipeline) => {
    harness.stages.push('filter');
    return filterSnapshots(input, pipeline);
  };
  const shown: string[][] = [];
  harness.deps.triageNearMisses = async (_app, _log, candidates: readonly TriageCandidate[]): Promise<TriageResult> => {
    harness.stages.push('fuzzy-triage');
    shown.push(candidates.map((c) => c.snapshot.tokenId));
    return {
      called: true,
      sent: candidates.map((c) => c.snapshot.tokenId),
      costUsd: options.cost ?? 0.02,
      decisions: candidates.map((c) => ({ tokenId: c.snapshot.tokenId, keep: verdicts[c.snapshot.tokenId] === true, reason: 'test' })),
    };
  };
  return { harness, shown };
}

const run = (harness: ReturnType<typeof makeHarness>, id: string, options = {}, app = makeConfig()) =>
  runPipeline(app, silentLogger, harness.deps, { runId: id, concurrency: 1, ...options });

describe('fuzzy near-miss triage in the pipeline', () => {
  test('a near-miss the model keeps is researched like any other token; a far miss is not', async () => {
    const { harness, shown } = setup({ 'solana:near': true });
    const record = await run(harness, 'r1');

    expect(shown).toEqual([['solana:near']]);
    expect(harness.researchCalls.sort()).toEqual(['solana:good', 'solana:near']);
    expect(record.stats.afterFilter).toBe(1);
    expect(record.stats.fuzzy).toMatchObject({ nearMiss: 1, triaged: 1, kept: 1, costUsd: 0.02, rejected: [], selected: ['solana:near'] });
    // Triage spend is on the run's books: two reports at $0.1 plus the call.
    expect(record.stats.llmCostUsd).toBeCloseTo(0.22, 6);
  });

  test('a kept near-miss competes for slots like any token, no special place', async () => {
    const { harness } = setup({ 'solana:near': true });
    const base = makeConfig();
    const record = await run(harness, 'r1', {}, makeConfig({ pipeline: { ...base.pipeline, maxTokensPerRun: 1 } }));
    // The identity triageOrder keeps input order, kept tokens first, so GOOD takes the one slot.
    expect(harness.researchCalls).toEqual(['solana:good']);
    expect(record.stats.fuzzy?.kept).toBe(1);
    expect(record.stats.fuzzy?.selected).toEqual([]);
  });

  test('a rejected near-miss is dropped, recorded, and not shown again within the cooldown', async () => {
    const store = new FakeStore();
    const first = setup({ 'solana:near': false }, { store });
    const r1 = await run(first.harness, 'r1');
    expect(first.harness.researchCalls).toEqual(['solana:good']);
    expect(r1.stats.fuzzy).toMatchObject({ nearMiss: 1, triaged: 1, kept: 0, rejected: ['solana:near'] });

    const second = setup({ 'solana:near': true }, { store });
    const r2 = await run(second.harness, 'r2');
    // Would have been kept this time, but never asked: no call, no cost.
    expect(second.shown).toEqual([]);
    expect(second.harness.researchCalls).toEqual(['solana:good']);
    expect(r2.stats.fuzzy).toMatchObject({ nearMiss: 1, triaged: 0, kept: 0, costUsd: 0 });
  });

  test('after the cooldown a rejected token is asked about again', async () => {
    const now = Date.parse('2026-11-30T12:00:00Z');
    const rejected = (id: string, startedAt: string): RunRecord => ({
      id, startedAt, status: 'ok',
      stats: { discovered: 0, afterFilter: 0, analysed: 0, reused: 0, alertsFired: 0, llmCostUsd: 0, sourceErrors: [], fuzzy: { nearMiss: 1, triaged: 1, kept: 0, costUsd: 0, rejected: ['solana:near'] } },
    });
    const recent = rejected('a', '2026-11-30T10:30:00Z');
    const old = rejected('b', '2026-11-30T09:00:00Z');
    expect([...recentRejections([recent], 'x', 2, now)]).toEqual(['solana:near']);
    expect([...recentRejections([old], 'x', 2, now)]).toEqual([]);
    expect([...recentRejections([recent], 'a', 2, now)]).toEqual([]);
    expect([...recentRejections([recent], 'x', 0, now)]).toEqual([]);
  });

  test('a token the model did not answer for is not rejected, so it is asked again', async () => {
    const store = new FakeStore();
    const first = setup({}, { store });
    first.harness.deps.triageNearMisses = async (_a, _l, candidates) => ({
      called: true, sent: candidates.map((c) => c.snapshot.tokenId), costUsd: 0.01, decisions: [],
    });
    const r1 = await run(first.harness, 'r1');
    expect(r1.stats.fuzzy).toMatchObject({ triaged: 1, kept: 0, rejected: [] });
    const second = setup({ 'solana:near': true }, { store });
    await run(second.harness, 'r2');
    expect(second.shown).toEqual([['solana:near']]);
  });

  test('--no-llm: no triage, near-misses stay dropped, nothing spent', async () => {
    const { harness, shown } = setup({ 'solana:near': true });
    const record = await run(harness, 'r1', { skipLlm: true });
    expect(shown).toEqual([]);
    expect(harness.researchCalls).toEqual([]);
    expect(harness.store.snapshots.map((s) => s.tokenId)).toEqual(['solana:good']);
    expect(record.stats.fuzzy).toMatchObject({ nearMiss: 1, triaged: 0, kept: 0, costUsd: 0 });
  });

  test('an exhausted budget means no triage either', async () => {
    const { harness, shown } = setup({ 'solana:near': true });
    const base = makeConfig();
    const app = makeConfig({ llm: { ...base.llm, maxCostUsdPerRun: 0 } });
    await run(harness, 'r1', {}, app);
    expect(shown).toEqual([]);
    expect(harness.store.snapshots.map((s) => s.tokenId)).toEqual(['solana:good']);
  });

  test('a failed triage call keeps nothing and says so, without failing the run', async () => {
    const { harness } = setup({});
    harness.deps.triageNearMisses = async (_a, _l, candidates) => ({
      called: true, sent: candidates.map((c) => c.snapshot.tokenId), costUsd: 0, decisions: [], failed: 'overloaded',
    });
    const record = await run(harness, 'r1');
    expect(record.status).toBe('partial');
    expect(record.stats.sourceErrors.map((e) => e.source)).toContain('triage');
    expect(record.stats.fuzzy?.rejected).toEqual([]);
    expect(harness.researchCalls).toEqual(['solana:good']);
  });

  test('FUZZY_TOLERANCE=0: the band is off, the model is never called', async () => {
    const { harness, shown } = setup({ 'solana:near': true });
    const base = makeConfig();
    const record = await run(harness, 'r1', {}, makeConfig({ pipeline: { ...base.pipeline, fuzzyTolerance: 0 } }));
    expect(shown).toEqual([]);
    expect(record.stats.fuzzy).toBeUndefined();
    expect(harness.researchCalls).toEqual(['solana:good']);
  });

  test('a harness with no triage dep drops near-misses', async () => {
    const harness = makeHarness({ snapshots: [GOOD, NEAR] });
    harness.deps.filterSnapshots = (input, pipeline) => filterSnapshots(input, pipeline);
    const record = await run(harness, 'r1');
    expect(harness.researchCalls).toEqual(['solana:good']);
    expect(record.stats.fuzzy).toMatchObject({ nearMiss: 1, triaged: 0 });
  });
});
