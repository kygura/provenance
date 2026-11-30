import { describe, expect, test } from 'bun:test';

import { type SourceId, type TrendingEntry, loadConfig, silentLogger } from '@provenance/core';

import { createSources, discoverTrending } from './discover';
import { SOURCE_PRECEDENCE, filterSnapshots, mergeToSnapshots, splitLanes } from './merge';

function entry(source: SourceId, tokenAddress: string, overrides: Partial<TrendingEntry> = {}): TrendingEntry {
  return {
    source,
    rank: 1,
    chain: 'ethereum',
    tokenAddress,
    symbol: tokenAddress.slice(2, 6).toUpperCase(),
    name: tokenAddress,
    capturedAt: '2026-09-24T00:00:00.000Z',
    metrics: {},
    ...overrides,
  };
}

const A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const C = '0xcccccccccccccccccccccccccccccccccccccccc';
const D = '0xdddddddddddddddddddddddddddddddddddddddd';

describe('SOURCE_PRECEDENCE', () => {
  test('launches sits below every trending source and above manual', () => {
    expect(SOURCE_PRECEDENCE.launches).toBeLessThan(SOURCE_PRECEDENCE.dextools);
    expect(SOURCE_PRECEDENCE.launches).toBeGreaterThan(SOURCE_PRECEDENCE.manual);
  });

  test('a trending reading wins over a launch reading for the same token', () => {
    const [snapshot] = mergeToSnapshots([
      entry('launches', A, { metrics: { liquidityUsd: 10, poolCreatedAt: '2026-09-22T00:00:00.000Z' } }),
      entry('dextools', A, { metrics: { liquidityUsd: 99 } }),
    ]);
    expect(snapshot?.metrics.liquidityUsd).toBe(99);
    // Fields only the launch row knows still fill in.
    expect(snapshot?.metrics.poolCreatedAt).toBe('2026-09-22T00:00:00.000Z');
  });
});

describe('mergeToSnapshots address validity', () => {
  test('drops unknown-chain and malformed-address entries, keeps valid ones', () => {
    const snapshots = mergeToSnapshots([
      entry('dexscreener', A),
      entry('dexscreener', '0x7', { chain: 'unknown' }),
      entry('dextools', '0xe', { chain: 'unknown' }),
      entry('geckoterminal', '0x7'),
      entry('geckoterminal', '0x' + 'b'.repeat(39)),
      entry('dexscreener', B, { chain: 'solana', tokenAddress: 'So11111111111111111111111111111111111111112' }),
    ]);
    expect(snapshots.map((s) => s.tokenId).sort()).toEqual([
      'ethereum:' + A,
      'solana:So11111111111111111111111111111111111111112',
    ]);
  });
});

describe('splitLanes', () => {
  test('launch-only goes to launches; trending, manual and mixes stay trending', () => {
    const snapshots = mergeToSnapshots([
      entry('launches', A),
      entry('launches', B),
      entry('geckoterminal', B),
      entry('manual', C),
      entry('manual', D),
      entry('launches', D),
    ]);
    const lanes = splitLanes(snapshots);
    expect(lanes.launches.map((s) => s.tokenAddress)).toEqual([A]);
    expect(lanes.trending.map((s) => s.tokenAddress).sort()).toEqual([B, C, D]);
  });

  test('a snapshot with no appearances is not a launch', () => {
    const [snapshot] = mergeToSnapshots([entry('dexscreener', A)]);
    const lanes = splitLanes([{ ...snapshot!, appearances: [] }]);
    expect(lanes.trending).toHaveLength(1);
    expect(lanes.launches).toHaveLength(0);
  });
});

describe('createSources', () => {
  test('builds the launch source only when both switches are on', () => {
    const ids = (env: Record<string, string>) => createSources(loadConfig(env), silentLogger).map((s) => s.id);
    expect(ids({})).toContain('launches');
    expect(ids({ LAUNCHES_ENABLED: '0' })).not.toContain('launches');

    const laneOff = loadConfig({});
    laneOff.launches.enabled = false;
    expect(createSources(laneOff, silentLogger).map((s) => s.id)).not.toContain('launches');
  });
});

describe('fixture discovery', () => {
  // The fixture run's trending lane: DexScreener and GeckoTerminal.
  const TRENDING_BEFORE: [string, number, number][] = [
    ['solana:BonG9kRThz5vQ1pXmY7wLd3cJf8sNqA4eV6uZtP1rKx', 2, 1],
    ['base:0x7a2b19cd4e5f60781b9c3ad2e4f5061728394ab0', 2, 2],
    ['bsc:0xb9e8d7c6a5f4321098765432109876543210fedc', 1, 3],
    ['solana:GrumPYcat9xKdWqR2sTv5mNhJ7bZuE3fA6yLpQ8nXeVd', 2, 4],
    ['solana:TurB2nQx8vKdMz5rLpY9wHcJ3sGf7aUe6tNqZ1BmXkRv', 1, 5],
    ['ethereum:0x4f3ca1b2d5e6789012abcdef3456789012345abc', 1, 3],
    ['ethereum:0x1c0de2f3a4b5c6d7e8f90123456789abcdef0123', 1, 4],
  ];

  test('launch rows do not change how the trending fixtures merge', async () => {
    const app = loadConfig({ USE_FIXTURES: '1', LAUNCHES_LOOKBACK_HOURS: '24' });
    const { entries, errors } = await discoverTrending(app, silentLogger);
    expect(errors).toEqual([]);

    const launchRows = entries.filter((row) => row.source === 'launches');
    expect(launchRows).toHaveLength(3);

    const lanes = splitLanes(mergeToSnapshots(entries));
    const trendingOnly = mergeToSnapshots(entries.filter((row) => row.source !== 'launches'));

    expect(lanes.trending).toEqual(trendingOnly);
    expect(lanes.trending.map((s) => [s.tokenId, s.sourceCount, s.bestRank])).toEqual(TRENDING_BEFORE);
    expect(lanes.launches.map((s) => s.symbol)).toEqual(['UNKNOWN', 'KERMIT', 'SHREK']);
  });
});

describe('filterSnapshots: maxMarketCapUsd', () => {
  const pipeline = { ...loadConfig({}).pipeline, minLiquidityUsd: 0, minVolume24hUsd: 0, minPoolAgeHours: 0 };
  const at = (address: string, metrics: TrendingEntry['metrics']) =>
    mergeToSnapshots([entry('geckoterminal', address, { metrics })])[0]!;

  test('drops an established token by size, never by age', () => {
    const result = filterSnapshots(
      [
        at(A, { marketCapUsd: 2_000_000_000, ageHours: 30_000 }),
        at(B, { marketCapUsd: 3_000_000, ageHours: 18_000 }),
        at(C, { ageHours: 20 }),
        at(D, { marketCapUsd: 15_000_000, fdvUsd: 200_000_000 }),
      ],
      pipeline,
    );
    expect(result.kept.map((s) => s.tokenAddress)).toEqual([B, C]);
    expect(result.dropped.map((d) => d.reason.split(':')[0])).toEqual(['maxMarketCapUsd', 'maxMarketCapUsd']);
  });

  test('the ceiling is soft: only past twice it is a token dropped', () => {
    const ceiling = pipeline.maxMarketCapUsd;
    const kept = filterSnapshots([at(A, { marketCapUsd: ceiling * 1.5 }), at(B, { marketCapUsd: ceiling * 2 + 1 })], pipeline);
    expect(kept.kept.map((s) => s.tokenAddress)).toEqual([A]);
  });

  test('0 turns the cap off', () => {
    expect(filterSnapshots([at(A, { marketCapUsd: 2e9 })], { ...pipeline, maxMarketCapUsd: 0 }).kept).toHaveLength(1);
  });
});

describe('filterSnapshots: unknown liquidity', () => {
  const pipeline = { ...loadConfig({}).pipeline, minVolume24hUsd: 0, minPoolAgeHours: 0, maxMarketCapUsd: 0 };
  const at = (address: string, liquidityUsd?: number) =>
    mergeToSnapshots([entry('dexscreener', address, { metrics: liquidityUsd === undefined ? {} : { liquidityUsd } })])[0]!;

  test('an unhydrated row is dropped, a deep enough one kept', () => {
    const result = filterSnapshots([at(A), at(B, 50_000), at(C, 1_000)], pipeline);
    expect(result.kept.map((s) => s.tokenAddress)).toEqual([B]);
    expect(result.dropped.map((d) => d.reason)).toEqual([
      'minLiquidityUsd: liquidity unknown (no market data for the token)',
      'minLiquidityUsd: known liquidity $1,000 < $25,000',
    ]);
  });
});

describe('filterSnapshots: fuzzy band', () => {
  const base = { ...loadConfig({}).pipeline, minLiquidityUsd: 100_000, minVolume24hUsd: 200_000, minPoolAgeHours: 2, maxMarketCapUsd: 10_000_000 };
  const pipeline = { ...base, fuzzyTolerance: 0.4 };
  const at = (address: string, metrics: TrendingEntry['metrics']) =>
    mergeToSnapshots([entry('dexscreener', address, { metrics: { liquidityUsd: 500_000, volume24hUsd: 900_000, ...metrics } })])[0]!;
  const ids = (list: { snapshot: { tokenAddress: string } }[]) => list.map((n) => n.snapshot.tokenAddress);

  test('liquidity just inside the band is a near-miss, just outside is dropped', () => {
    const result = filterSnapshots([at(A, { liquidityUsd: 60_000 }), at(B, { liquidityUsd: 59_999 })], pipeline);
    expect(ids(result.nearMiss)).toEqual([A]);
    expect(result.nearMiss[0]!.reasons[0]).toStartWith('minLiquidityUsd:');
    expect(result.dropped.map((d) => d.tokenId.split(':')[1])).toEqual([B]);
    expect(result.kept).toEqual([]);
  });

  test('24h volume has the same band', () => {
    const result = filterSnapshots([at(A, { volume24hUsd: 120_000 }), at(B, { volume24hUsd: 119_999 })], pipeline);
    expect(ids(result.nearMiss)).toEqual([A]);
    expect(result.dropped).toHaveLength(1);
  });

  test('a token at or above the threshold is kept, not a near-miss', () => {
    const result = filterSnapshots([at(A, { liquidityUsd: 100_000 })], pipeline);
    expect(result.kept).toHaveLength(1);
    expect(result.nearMiss).toEqual([]);
  });

  test('the market-cap hard drop widens to 2x the ceiling times (1 + tolerance)', () => {
    const hard = 2 * 10_000_000;
    const result = filterSnapshots(
      [at(A, { marketCapUsd: hard * 1.4 }), at(B, { marketCapUsd: hard * 1.4 + 1 }), at(C, { marketCapUsd: hard * 1.1, fdvUsd: hard * 1.3 })],
      pipeline,
    );
    expect(ids(result.nearMiss)).toEqual([A, C]);
    expect(result.dropped).toHaveLength(1);
    expect(result.nearMiss[0]!.reasons[0]).toStartWith('maxMarketCapUsd:');
  });

  test('unknown liquidity never fuzzes', () => {
    const snap = mergeToSnapshots([entry('dexscreener', A, { metrics: {} })])[0]!;
    const result = filterSnapshots([snap], pipeline);
    expect(result.nearMiss).toEqual([]);
    expect(result.dropped[0]!.reason).toStartWith('minLiquidityUsd: liquidity unknown');
  });

  test('pool age never fuzzes, even when everything else is inside the band', () => {
    const result = filterSnapshots([at(A, { liquidityUsd: 80_000, ageHours: 1.9 })], pipeline);
    expect(result.nearMiss).toEqual([]);
    expect(result.dropped[0]!.reason).toStartWith('minPoolAgeHours:');
  });

  test('a chain outside the configured list never fuzzes', () => {
    const result = filterSnapshots([at(A, { liquidityUsd: 80_000 })], { ...pipeline, chains: ['solana'] });
    expect(result.nearMiss).toEqual([]);
    expect(result.dropped[0]!.reason).toStartWith('chain:');
  });

  test('one miss inside the band and another outside it is a drop, reported for the outside one', () => {
    const result = filterSnapshots([at(A, { liquidityUsd: 80_000, volume24hUsd: 10_000 })], pipeline);
    expect(result.nearMiss).toEqual([]);
    expect(result.dropped[0]!.reason).toStartWith('minVolume24hUsd:');
  });

  test('two misses both inside the band list both reasons', () => {
    const result = filterSnapshots([at(A, { liquidityUsd: 80_000, volume24hUsd: 150_000 })], pipeline);
    expect(result.nearMiss[0]!.reasons.map((r) => r.split(':')[0])).toEqual(['minLiquidityUsd', 'minVolume24hUsd']);
  });

  test('a tolerance of 0 disables the band: same kept and dropped as before, no near-misses', () => {
    const off = { ...base, fuzzyTolerance: 0 };
    const result = filterSnapshots([at(A, { liquidityUsd: 99_999 }), at(B, { volume24hUsd: 199_999 }), at(C, { marketCapUsd: 20_000_001 })], off);
    expect(result.nearMiss).toEqual([]);
    expect(result.kept).toEqual([]);
    expect(result.dropped.map((d) => d.reason.split(':')[0])).toEqual(['minLiquidityUsd', 'minVolume24hUsd', 'maxMarketCapUsd']);
  });

  test('FUZZY_TOLERANCE reads from the environment, defaulting to 0.4', () => {
    expect(loadConfig({}).pipeline.fuzzyTolerance).toBe(0.4);
    expect(loadConfig({ FUZZY_TOLERANCE: '0' }).pipeline.fuzzyTolerance).toBe(0);
    expect(loadConfig({ FUZZY_TOLERANCE: '-1' }).pipeline.fuzzyTolerance).toBe(0);
    expect(loadConfig({}).pipeline).toMatchObject({ triageMaxTokens: 20, triageCooldownHours: 2 });
  });
});
