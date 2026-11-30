import { describe, expect, test } from 'bun:test';
import type { ChainAnalysis, TokenSnapshot } from '@provenance/core';
import { LibsqlStore } from './libsql-store';

const A = 'solana:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function snapshot(tokenId: string, capturedAt: string, liquidityUsd: number): TokenSnapshot {
  const [chain, address] = tokenId.split(':') as [TokenSnapshot['chain'], string];
  return {
    tokenId,
    chain,
    tokenAddress: address,
    symbol: 'AAAA',
    name: 'Token A',
    description: 'a description',
    socials: {},
    metrics: { liquidityUsd },
    pairs: [],
    appearances: [],
    bestRank: 1,
    sourceCount: 1,
    capturedAt,
  };
}

function chainAnalysis(tokenId: string, fetchedAt: string, top10Pct: number): ChainAnalysis {
  const [chain, address] = tokenId.split(':') as [ChainAnalysis['chain'], string];
  return { tokenId, chain, tokenAddress: address, method: 'rpc', top10Pct, topHolders: [], flags: [], notes: [], fetchedAt };
}

async function freshStore(): Promise<LibsqlStore> {
  const store = new LibsqlStore({ url: ':memory:' });
  await store.migrate();
  return store;
}

describe('latestSnapshot and latestChainAnalysis', () => {
  test('return the newest stored row for a token, from whichever run holds it', async () => {
    const store = await freshStore();
    await store.startRun('r1');
    await store.startRun('r2');
    await store.saveSnapshot('r1', snapshot(A, '2026-11-01T00:00:00.000Z', 100));
    await store.saveSnapshot('r2', snapshot(A, '2026-11-02T00:00:00.000Z', 200));
    await store.saveChainAnalysis('r1', chainAnalysis(A, '2026-11-01T00:00:00.000Z', 10));
    await store.saveChainAnalysis('r2', chainAnalysis(A, '2026-11-02T00:00:00.000Z', 20));

    const latest = await store.latestSnapshot(A);
    expect(latest?.metrics.liquidityUsd).toBe(200);
    expect(latest?.symbol).toBe('AAAA');
    expect(latest?.description).toBe('a description');
    expect((await store.latestChainAnalysis(A))?.top10Pct).toBe(20);
  });

  test('an unknown token is null', async () => {
    const store = await freshStore();
    expect(await store.latestSnapshot(A)).toBeNull();
    expect(await store.latestChainAnalysis(A)).toBeNull();
  });
});

describe('outcome candidates and the new lanes', () => {
  test('a score from an ingest or manual run is never labelled', async () => {
    const store = await freshStore();
    const now = '2026-11-20T12:00:00.000Z';
    for (const [id, lane] of [['full', 'full'], ['ing', 'ingest'], ['man', 'manual']] as const) {
      const token = `solana:${id.toUpperCase().padEnd(44, 'X')}`;
      await store.startRun(id);
      await store.raw.execute({
        sql: `UPDATE runs SET started_at = ?, stats_json = json_set(stats_json, '$.lane', ?) WHERE id = ?`,
        args: ['2026-11-15T01:00:00.000Z', lane, id],
      });
      await store.saveTokenBundle(id, {
        snapshot: snapshot(token, '2026-11-15T01:01:00.000Z', 50_000),
        score: {
          tokenId: token,
          total: 60,
          tier: 'B',
          components: { recycling: 1, memetic: 1, distribution: 1, liquidity: 1, momentum: 1, authenticity: 1 },
          penalties: [],
          computedAt: '2026-11-15T01:02:00.000Z',
        },
      });
    }
    const candidates = await store.outcomeCandidates({ horizonHours: 72, now });
    expect(candidates.map((c) => c.runId)).toEqual(['full']);
  });
});
