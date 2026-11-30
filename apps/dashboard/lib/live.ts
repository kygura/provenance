import { tmpdir } from 'node:os';
import {
  CHAIN_PRIORITY,
  deferAboveSoftCap,
  loadConfig,
  selectByChain,
  silentLogger,
  sizeUsd,
  type TokenSnapshot,
} from '@provenance/core';
import {
  discoverTrending,
  filterSnapshots,
  mergeToSnapshots,
  splitLanes,
  triageOrder,
} from '@provenance/sources';
import { reportedTokens } from '@/lib/data';
import { getLiveOverrides } from '@/lib/liveSettings';

/**
 * Live discovery for the /live page: the same first stages the worker runs
 * (discover, merge, split lanes, filter, triage), with nothing written anywhere.
 * The result is cached per server instance so many pollers share one fetch.
 */

export type LiveStatus = 'kept' | 'near-miss' | 'dropped' | 'launch';

export interface LiveRow {
  tokenId: string;
  chain: string;
  address: string;
  symbol: string;
  name: string;
  lane: 'trending' | 'launch';
  status: LiveStatus;
  /** Why it was dropped, or how close it came. */
  reason?: string;
  /** Kept tokens: would the worker's per-run cap take it, and at which position. */
  wouldScan?: boolean;
  triageRank?: number;
  liquidityUsd?: number;
  volume24hUsd?: number;
  marketCapUsd?: number;
  ageHours?: number;
  priceChange24h?: number;
  bestRank: number;
  sourceCount: number;
  sources: string[];
  pairUrl?: string;
  /** Has a provenance report in the database. undefined when the DB was unreachable. */
  reported?: boolean;
}

export interface LivePayload {
  generatedAt: string;
  ageSeconds: number;
  cached: boolean;
  dbAvailable: boolean;
  nearMissSupported: boolean;
  errors: { source: string; error: string }[];
  /** The scan filters this snapshot was built with (GitHub variables when readable, else env/defaults). */
  effective: { chains: string[]; minLiquidityUsd: number; maxMarketCapUsd: number };
  counts: { trending: number; launches: number; kept: number; nearMiss: number; dropped: number };
  rows: LiveRow[];
}

const TTL_MS = 60_000;
let cache: { at: number; payload: LivePayload } | undefined;
let inflight: Promise<LivePayload> | undefined;

export async function getLive(): Promise<LivePayload> {
  const now = Date.now();
  if (cache && now - cache.at < TTL_MS) return withAge(cache.payload, cache.at, true);
  inflight ??= build()
    .then((payload) => {
      cache = { at: Date.now(), payload };
      return payload;
    })
    .finally(() => {
      inflight = undefined;
    });
  const payload = await inflight;
  return withAge(payload, cache?.at ?? Date.now(), false);
}

function withAge(payload: LivePayload, at: number, cached: boolean): LivePayload {
  return { ...payload, cached, ageSeconds: Math.max(0, Math.round((Date.now() - at) / 1000)) };
}

/** `nearMiss` may or may not exist on FilterResult yet; read it without depending on it. */
function readNearMiss(result: object): Map<string, string> | undefined {
  if (!('nearMiss' in result)) return undefined;
  const raw = (result as { nearMiss?: unknown }).nearMiss;
  if (!Array.isArray(raw)) return undefined;
  const out = new Map<string, string>();
  for (const item of raw) {
    if (typeof item === 'string') {
      out.set(item, 'near miss');
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const id = typeof o.tokenId === 'string' ? o.tokenId : undefined;
      if (!id) continue;
      const why = [o.reason, o.detail, o.note].find((v): v is string => typeof v === 'string');
      out.set(id, why ?? 'near miss');
    }
  }
  return out;
}

function toRow(
  s: TokenSnapshot,
  lane: LiveRow['lane'],
  status: LiveStatus,
  reason?: string,
): LiveRow {
  const m = s.metrics;
  return {
    tokenId: s.tokenId,
    chain: s.chain,
    address: s.tokenAddress,
    symbol: s.symbol,
    name: s.name,
    lane,
    status,
    reason,
    liquidityUsd: m.liquidityUsd,
    volume24hUsd: m.volume24hUsd,
    marketCapUsd: m.marketCapUsd ?? sizeUsd(m),
    ageHours: m.ageHours,
    priceChange24h: m.priceChange24h,
    bestRank: s.bestRank,
    sourceCount: s.sourceCount,
    sources: [...new Set(s.appearances.map((a) => a.source))],
    pairUrl: s.pairs[0]?.url,
  };
}

async function build(): Promise<LivePayload> {
  // Vercel's filesystem is read-only outside /tmp; core creates the RPC cache dir at load.
  // GitHub repository variables (what the worker runs with) override process.env when readable.
  const overrides = await getLiveOverrides();
  const app = loadConfig({ ...process.env, ...overrides, RPC_CACHE_DIR: process.env.RPC_CACHE_DIR ?? tmpdir() + '/provenance-rpc-cache' });
  const log = silentLogger;
  const discovery = await discoverTrending(app, log);
  const merged = mergeToSnapshots(discovery.entries);
  const { trending, launches } = splitLanes(merged);

  const filtered = filterSnapshots(trending, app.pipeline);
  const nearMiss = readNearMiss(filtered);
  const droppedReason = new Map(filtered.dropped.map((d) => [d.tokenId, d.reason]));

  // Same ordering and cap the worker applies, so "would scan" matches a real run.
  const triaged = deferAboveSoftCap(triageOrder(filtered.kept), app.pipeline.maxMarketCapUsd);
  const cap = Math.max(0, app.pipeline.maxTokensPerRun);
  const selected = new Set(
    (app.pipeline.chains.length > 1 ? selectByChain(triaged, cap, CHAIN_PRIORITY) : triaged.slice(0, cap)).map(
      (s) => s.tokenId,
    ),
  );
  const rank = new Map(triaged.map((s, i) => [s.tokenId, i + 1]));
  const keptIds = new Set(filtered.kept.map((s) => s.tokenId));

  const rows: LiveRow[] = [];
  for (const s of trending) {
    if (keptIds.has(s.tokenId)) {
      const row = toRow(s, 'trending', 'kept');
      row.triageRank = rank.get(s.tokenId);
      row.wouldScan = selected.has(s.tokenId);
      rows.push(row);
    } else if (nearMiss?.has(s.tokenId)) {
      rows.push(toRow(s, 'trending', 'near-miss', nearMiss.get(s.tokenId) ?? droppedReason.get(s.tokenId)));
    } else {
      rows.push(toRow(s, 'trending', 'dropped', droppedReason.get(s.tokenId)));
    }
  }
  // Launches go through the launch lane's own gates in the worker, not this filter.
  for (const s of launches) rows.push(toRow(s, 'launch', 'launch'));

  // Join with the database so the owner can see what is new.
  const seen = await reportedTokens(rows.map((r) => r.tokenId));
  if (seen.ok) for (const r of rows) r.reported = seen.value.has(r.tokenId);

  return {
    generatedAt: new Date().toISOString(),
    ageSeconds: 0,
    cached: false,
    dbAvailable: seen.ok,
    nearMissSupported: nearMiss !== undefined,
    effective: {
      chains: [...app.pipeline.chains],
      minLiquidityUsd: app.pipeline.minLiquidityUsd,
      maxMarketCapUsd: app.pipeline.maxMarketCapUsd,
    },
    errors: discovery.errors.map((e) => ({ source: String(e.source), error: String(e.error).slice(0, 200) })),
    counts: {
      trending: trending.length,
      launches: launches.length,
      kept: filtered.kept.length,
      nearMiss: rows.filter((r) => r.status === 'near-miss').length,
      dropped: rows.filter((r) => r.status === 'dropped').length,
    },
    rows,
  };
}
