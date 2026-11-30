/**
 * Wallet history for the smart-money list (docs/wallets.md): who bought a
 * winner early, who holds it now, and how many tokens a wallet bought in all.
 *
 * Manual backfill only. Nothing in the scheduled pipeline imports this file;
 * `cli.ts wallets` does, and it spends real explorer and RPC quota (Etherscan
 * V2, Helius). So every fetcher is bounded: a page cap, a rate limit, a
 * timeout.
 *
 * Every function here never throws. A failure (no key, a refused plan, a bad
 * page) becomes a note and a partial or empty result, because "we could not
 * read it" must not read as "nobody bought". Notes never carry an API key:
 * they are printed and may be pasted into an issue.
 */
import { MAX_TOKENS_TRADED, RateLimiter, silentLogger, tokenId as makeTokenId, type Chain, type WalletActivity, type WalletPosition } from '@provenance/core';
import { isZeroAddress } from './abi';
import { ETHERSCAN_CHAIN_IDS, ETHERSCAN_V2_URL } from './explorer';
import { isEvmBurnAddress, labelIsExcluded, lookupEvmAddress, lookupSolanaAddress } from './labels';
import { HttpRpcTransport, RpcClient, describe, type RpcTransport } from './rpc';
import { bucketByOwner, resolveOwners, safeBigInt, type LargestAccount } from './solana';

export const HELIUS_RPC_URL = 'https://mainnet.helius-rpc.com/';
/** Etherscan returns at most this many rows per page. */
export const ETHERSCAN_PAGE_SIZE = 1000;
/** Transactions per `getTransactionsForAddress` page when reading a mint's first buyers. */
export const HELIUS_BUYER_PAGE_LIMIT = 100;
/** Transactions per page when counting what a wallet traded; the method allows up to 1000 in `full` mode. */
export const HELIUS_ACTIVITY_PAGE_LIMIT = 1000;
/**
 * `maxSupportedTransactionVersion` for `getTransactionsForAddress`. Without it
 * only legacy transactions come back, which would hide every Jupiter route
 * (v0). Helius documents 1 as "legacy, v0 and v1".
 */
export const HELIUS_MAX_TX_VERSION = 1;

export interface HistoryOptions {
  /** Receives the reason whenever a result is partial or empty. */
  notes: string[];
  fetchImpl?: typeof fetch;
  /**
   * Minimum gap between calls to one host. Defaults: 350 ms for Etherscan (the
   * free tier allows 5/s; this stays near 3/s) and 300 ms for Blockscout.
   */
  rateLimitMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** What an early-buyer read returns: the positions and the first trade's time. */
export interface BuyerHistory {
  positions: WalletPosition[];
  launchedAt?: string;
}

/** Keeps a key out of notes. Also masks the URL-encoded spelling. */
function redact(text: string, key: string): string {
  if (!key) return text;
  return text.split(key).join('<redacted>').split(encodeURIComponent(key)).join('<redacted>');
}

function errorText(error: unknown, key: string): string {
  return redact(error instanceof Error ? error.message : String(error), key).slice(0, 240);
}

const LIMITERS = new Map<string, RateLimiter>();

/** One limiter per host and gap, shared process-wide like the explorer's. */
function limiterFor(host: string, gapMs: number): RateLimiter {
  const id = `${host}|${gapMs}`;
  let limiter = LIMITERS.get(id);
  if (!limiter) {
    limiter = new RateLimiter(gapMs);
    LIMITERS.set(id, limiter);
  }
  return limiter;
}

const isoFromSeconds = (seconds: number): string => new Date(seconds * 1000).toISOString();

// ---------------------------------------------------------------- Etherscan / Blockscout

/**
 * Blockscout's Etherscan-compatible API, one per chain. It needs no key, which
 * is why it exists here: Etherscan's free key refuses Base ("Free API access
 * is not supported for this chain").
 */
export const BLOCKSCOUT_API_URLS: Partial<Record<Chain, string>> = {
  base: 'https://base.blockscout.com/api',
  ethereum: 'https://eth.blockscout.com/api',
};
/** Chains read from Blockscout without asking Etherscan first (known refused on the free key). */
const BLOCKSCOUT_FIRST: ReadonlySet<Chain> = new Set<Chain>(['base']);
const DEFAULT_ETHERSCAN_GAP_MS = 350;
const DEFAULT_BLOCKSCOUT_GAP_MS = 300;
const FREE_TIER_REFUSAL = /free api access is not supported for this chain/i;

/** Chains whose Etherscan free tier refused us in this process: Etherscan is not asked again. */
const REFUSED_CHAINS = new Set<Chain>();
/** getblocknobytime answers by (chain, timestamp, closest): every wallet of a run shares one window. */
const BLOCK_MEMO = new Map<string, Promise<string | undefined>>();
const REQUEST_COUNTS = { etherscan: 0, blockscout: 0, alchemy: 0 };

/** Approximate HTTP requests sent per host since the last reset (retries included). */
export function getRequestCounts(): { etherscan: number; blockscout: number; alchemy: number } {
  return { ...REQUEST_COUNTS };
}

/** Clears request counters, remembered refusals and memoised block lookups. Tests, and a fresh CLI run. */
export function resetHistoryState(): void {
  REFUSED_CHAINS.clear();
  BLOCK_MEMO.clear();
  REQUEST_COUNTS.etherscan = 0;
  REQUEST_COUNTS.blockscout = 0;
  REQUEST_COUNTS.alchemy = 0;
}

/** Whether the chain can be read without ETHERSCAN_API_KEY. */
export function evmHistoryNeedsKey(chain: Chain): boolean {
  return !(BLOCKSCOUT_FIRST.has(chain) && BLOCKSCOUT_API_URLS[chain]);
}

interface EtherscanBody {
  status?: unknown;
  message?: unknown;
  result?: unknown;
}

interface EtherscanContext extends HistoryOptions {
  chain: Chain;
  key: string;
}

type Backend = 'etherscan' | 'blockscout';
interface ApiOutcome {
  value: unknown | undefined;
  /** Etherscan said its free tier does not cover this chain. */
  refused?: boolean;
}

/** One call to one backend. Never throws; failures are notes. Backs off once on a rate limit. */
async function callApi(ctx: EtherscanContext, backend: Backend, params: Record<string, string>): Promise<ApiOutcome> {
  const name = backend === 'etherscan' ? 'Etherscan' : 'Blockscout';
  let url: URL;
  if (backend === 'etherscan') {
    const chainId = ETHERSCAN_CHAIN_IDS[ctx.chain];
    if (chainId === undefined) {
      ctx.notes.push(`no Etherscan V2 chain id for ${ctx.chain}.`);
      return { value: undefined };
    }
    url = new URL(ETHERSCAN_V2_URL);
    for (const [k, v] of Object.entries({ chainid: String(chainId), ...params, apikey: ctx.key })) url.searchParams.set(k, v);
  } else {
    // The Etherscan key is never sent to Blockscout.
    url = new URL(BLOCKSCOUT_API_URLS[ctx.chain] as string);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  }
  const key = backend === 'etherscan' ? ctx.key : '';
  const limiter = limiterFor(url.host, ctx.rateLimitMs ?? (backend === 'etherscan' ? DEFAULT_ETHERSCAN_GAP_MS : DEFAULT_BLOCKSCOUT_GAP_MS));

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      REQUEST_COUNTS[backend] += 1;
      const response = await limiter.run(() =>
        (ctx.fetchImpl ?? fetch)(url.toString(), {
          headers: { accept: 'application/json' },
          signal: AbortSignal.any([AbortSignal.timeout(ctx.timeoutMs ?? 20_000), ...(ctx.signal ? [ctx.signal] : [])]),
        }),
      );
      const text = await response.text();
      let body: EtherscanBody;
      try {
        body = JSON.parse(text) as EtherscanBody;
      } catch {
        ctx.notes.push(
          backend === 'blockscout'
            ? `Blockscout returned a non-JSON page (likely a bot challenge) for ${ctx.chain}`
            : `Etherscan answered a non-JSON page (HTTP ${response.status}).`,
        );
        return { value: undefined };
      }
      if (!response.ok) {
        ctx.notes.push(`${name} answered HTTP ${response.status}.`);
        return { value: undefined };
      }
      if (Array.isArray(body?.result)) return { value: body.result };
      const reason = typeof body?.result === 'string' ? body.result : String(body?.message ?? 'unknown error');
      if (/no transactions found|no records found|no token transfers found/i.test(`${body?.message} ${reason}`)) return { value: [] };
      if (backend === 'etherscan' && FREE_TIER_REFUSAL.test(`${body?.message} ${reason}`)) return { value: undefined, refused: true };
      if (attempt === 0 && /rate limit/i.test(reason)) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        continue;
      }
      // getblocknobytime answers status "1" with a string result (Blockscout: {blockNumber}).
      if (String(body?.status) === '1') return { value: body.result };
      ctx.notes.push(`${name} said "${redact(reason, key).slice(0, 160)}".`);
      return { value: undefined };
    } catch (error) {
      ctx.notes.push(`${name} request failed: ${errorText(error, key)}`);
      return { value: undefined };
    }
  }
  return { value: undefined };
}

/**
 * One explorer call, routed. Chains Etherscan's free tier refuses go to
 * Blockscout: Base from the start, any other chain after Etherscan's refusal
 * (remembered for the process, so Etherscan is asked at most once per chain).
 * Undefined on any failure, with the reason in `notes`; `[]` for "no
 * transactions found".
 */
async function etherscan(ctx: EtherscanContext, params: Record<string, string>): Promise<unknown | undefined> {
  const hasBlockscout = BLOCKSCOUT_API_URLS[ctx.chain] !== undefined;
  if (hasBlockscout && (BLOCKSCOUT_FIRST.has(ctx.chain) || REFUSED_CHAINS.has(ctx.chain))) {
    return (await callApi(ctx, 'blockscout', params)).value;
  }
  if (!ctx.key) {
    ctx.notes.push('ETHERSCAN_API_KEY is not set.');
    return undefined;
  }
  const first = await callApi(ctx, 'etherscan', params);
  if (!first.refused) return first.value;
  if (!hasBlockscout) {
    ctx.notes.push(`Etherscan's free tier does not cover ${ctx.chain}, and no Blockscout fallback is known for it.`);
    return undefined;
  }
  REFUSED_CHAINS.add(ctx.chain);
  return (await callApi(ctx, 'blockscout', params)).value;
}

interface TokenTx {
  from?: unknown;
  to?: unknown;
  contractAddress?: unknown;
  timeStamp?: unknown;
  blockNumber?: unknown;
}

const lower = (value: unknown): string | undefined => (typeof value === 'string' ? value.toLowerCase() : undefined);

/** Addresses that are not a person: burn, zero, a labelled router, pool or bonding curve. */
function isEvmInfrastructure(address: string): boolean {
  return isZeroAddress(address) || isEvmBurnAddress(address) || labelIsExcluded(lookupEvmAddress(address)?.label);
}

export interface EvmEarlyBuyersInput extends HistoryOptions {
  chain: Chain;
  token: string;
  /** Lowercase pool addresses; a buy is a transfer out of one of them. */
  pools: readonly string[];
  etherscanApiKey: string;
  /** Most positions returned. */
  limit?: number;
  /** Etherscan pages read, 1000 transfers each. */
  maxPages?: number;
}

/**
 * First buyers of an EVM token, in order, from the explorer's token-transfer
 * list (oldest first).
 *
 * A buy is a transfer out of a pool. Launch is the first such transfer, even
 * when its recipient is later excluded: that is when trading opened. Router
 * and pool recipients, burn addresses and the token contract itself (tax
 * collection) are skipped, so what is left is the wallet that received the
 * tokens. A buy routed through an unlabelled aggregator contract is credited
 * to that contract, not the person behind it: an undercount of real buyers,
 * not a false match.
 *
 * Needs the launch pool in `pools`. DexScreener lists current pools, so a
 * token whose first pool has since been abandoned reads as "no buys found"
 * and gets a note.
 */
export async function fetchEvmEarlyBuyers(input: EvmEarlyBuyersInput): Promise<BuyerHistory> {
  const { notes } = input;
  const key = input.etherscanApiKey.trim();
  if (!key && evmHistoryNeedsKey(input.chain)) {
    notes.push('early buyers not read: ETHERSCAN_API_KEY is not set.');
    return { positions: [] };
  }
  const token = input.token.toLowerCase();
  const pools = new Set(input.pools.map((pool) => pool.toLowerCase()));
  if (pools.size === 0) {
    notes.push('early buyers not read: no pool addresses known for the token.');
    return { positions: [] };
  }
  const limit = Math.max(1, input.limit ?? 200);
  const tokenId = makeTokenId(input.chain, token);
  const ctx: EtherscanContext = { ...input, key };

  const positions: WalletPosition[] = [];
  const seen = new Set<string>();
  let launchSeconds: number | undefined;
  for (let page = 1; page <= (input.maxPages ?? 5); page++) {
    const rows = await etherscan(ctx, {
      module: 'account',
      action: 'tokentx',
      contractaddress: token,
      startblock: '0',
      endblock: '99999999',
      page: String(page),
      offset: String(ETHERSCAN_PAGE_SIZE),
      sort: 'asc',
    });
    if (!Array.isArray(rows)) break;
    for (const row of rows as TokenTx[]) {
      const from = lower(row.from);
      const to = lower(row.to);
      const seconds = Number(row.timeStamp);
      if (!from || !to || !Number.isFinite(seconds) || !pools.has(from) || pools.has(to)) continue;
      launchSeconds ??= seconds;
      if (to === token || isEvmInfrastructure(to) || seen.has(to)) continue;
      seen.add(to);
      positions.push({
        wallet: to,
        chain: input.chain,
        tokenId,
        role: 'early-buyer',
        firstBuyAt: isoFromSeconds(seconds),
        minutesAfterLaunch: Math.max(0, (seconds - launchSeconds) / 60),
        rank: positions.length + 1,
      });
      if (positions.length >= limit) break;
    }
    if (positions.length >= limit || rows.length < ETHERSCAN_PAGE_SIZE) break;
  }
  if (launchSeconds === undefined) {
    notes.push(`no buy from a known pool found for ${token}: the launch pool may no longer be listed.`);
    return { positions };
  }
  return { positions, launchedAt: isoFromSeconds(launchSeconds) };
}

// ---------------------------------------------------------------- Alchemy

/**
 * Alchemy network slug per chain, for `https://{net}.g.alchemy.com/v2/{key}`.
 * Used for Base early buyers: Etherscan's free key refuses Base, Blockscout
 * challenges GitHub runners, and Alchemy's free-tier `eth_getLogs` is limited
 * to a 10-block range, so `alchemy_getAssetTransfers` reads the history instead.
 */
export const ALCHEMY_NETWORKS: Partial<Record<Chain, string>> = {
  base: 'base-mainnet',
  ethereum: 'eth-mainnet',
};
/**
 * The free tier meters compute units per second: a 100-call getCode batch
 * tripped HTTP 429 in a live run, so batches stay small, calls are spaced,
 * and a 429 is retried with backoff rather than dropped.
 */
const DEFAULT_ALCHEMY_GAP_MS = 300;
/** `eth_getCode` calls per JSON-RPC batch. */
const ALCHEMY_CODE_BATCH = 20;
/** Waits before each retry of an HTTP 429, in ms. */
const ALCHEMY_RETRY_MS = [1000, 2500, 5000];
/** `maxCount` of a transfers page (hex, 1000). */
const ALCHEMY_PAGE_COUNT = '0x3e8';

export interface AlchemyBuyersInput extends HistoryOptions {
  chain: Chain;
  token: string;
  alchemyApiKey: string;
  /** Most positions returned. */
  limit?: number;
  /** `alchemy_getAssetTransfers` pages read, 1000 transfers each. */
  maxPages?: number;
  /** Backoff waits for HTTP 429 retries, in ms (tests pass zeros). */
  retryMs?: readonly number[];
}

interface AlchemyTransfer {
  from?: unknown;
  to?: unknown;
  blockNum?: unknown;
  metadata?: { blockTimestamp?: unknown };
}

interface AlchemyCtx {
  url: string;
  key: string;
  notes: string[];
  fetchImpl?: typeof fetch;
  gapMs: number;
  /** Test hook: backoff waits for HTTP 429 retries. */
  retryMs?: readonly number[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** POSTs one JSON body to Alchemy. Undefined on any failure, with a key-free note. */
async function alchemyPost(ctx: AlchemyCtx, body: unknown, attempt = 0): Promise<unknown | undefined> {
  const limiter = limiterFor(new URL(ctx.url).host, ctx.gapMs);
  try {
    REQUEST_COUNTS.alchemy += 1;
    const response = await limiter.run(() =>
      (ctx.fetchImpl ?? fetch)(ctx.url, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(ctx.timeoutMs ?? 20_000), ...(ctx.signal ? [ctx.signal] : [])]),
      }),
    );
    const text = await response.text();
    if (response.status === 429 && attempt < ALCHEMY_RETRY_MS.length) {
      await new Promise((resolve) => setTimeout(resolve, ctx.retryMs?.[attempt] ?? ALCHEMY_RETRY_MS[attempt]));
      return alchemyPost(ctx, body, attempt + 1);
    }
    if (!response.ok) {
      ctx.notes.push(`Alchemy answered HTTP ${response.status}${response.status === 429 ? ` after ${attempt} retries` : ''}.`);
      return undefined;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      ctx.notes.push(`Alchemy answered a non-JSON page (HTTP ${response.status}).`);
      return undefined;
    }
  } catch (error) {
    ctx.notes.push(`Alchemy request failed: ${errorText(error, ctx.key)}`);
    return undefined;
  }
}

const isEoaCode = (code: string): boolean => code === '0x' || code === '0x0' || code.toLowerCase().startsWith('0xef0100');

/**
 * `eth_getCode` for addresses not yet in `known`, in small JSON-RPC batches.
 * Fills `known` with true (contract) or false (EOA, including EIP-7702
 * delegated accounts); an address the node did not answer stays out.
 */
async function alchemyCodeBatch(ctx: AlchemyCtx, addresses: readonly string[], known: Map<string, boolean>): Promise<void> {
  const todo = [...new Set(addresses)].filter((address) => !known.has(address));
  for (let i = 0; i < todo.length; i += ALCHEMY_CODE_BATCH) {
    const chunk = todo.slice(i, i + ALCHEMY_CODE_BATCH);
    const body = chunk.map((address, index) => ({ jsonrpc: '2.0', id: index, method: 'eth_getCode', params: [address, 'latest'] }));
    const answer = await alchemyPost(ctx, body);
    if (!Array.isArray(answer)) {
      if (answer !== undefined) ctx.notes.push('Alchemy eth_getCode batch returned an unexpected payload.');
      continue;
    }
    for (const entry of answer as { id?: unknown; result?: unknown }[]) {
      const address = typeof entry?.id === 'number' ? chunk[entry.id] : undefined;
      if (address !== undefined && typeof entry.result === 'string') known.set(address, !isEoaCode(entry.result));
    }
  }
}

/**
 * First buyers of an EVM token read straight from the chain through Alchemy's
 * `alchemy_getAssetTransfers` (oldest first), for Base. No pool list is needed:
 * a buy is a transfer whose sender is a contract (a pool or router) and whose
 * recipient is an EOA. Mints from the zero address, transfers to contracts and
 * EOA-to-EOA transfers are not buys. Code is read once per distinct address
 * through one JSON-RPC batch per page. About 1-3 calls per token.
 *
 * A buy through an unlabelled aggregator is credited to its recipient, which
 * is the person: no router sits between them and the token after the swap.
 * The first transfer per buyer counts; rank is first-buy order.
 */
export async function fetchEvmEarlyBuyersAlchemy(input: AlchemyBuyersInput): Promise<BuyerHistory> {
  const { notes } = input;
  const key = (input.alchemyApiKey ?? '').trim();
  try {
    if (!key) {
      notes.push('early buyers not read: ALCHEMY_API_KEY is not set.');
      return { positions: [] };
    }
    const net = ALCHEMY_NETWORKS[input.chain];
    if (!net) {
      notes.push(`early buyers not read: no Alchemy network known for ${input.chain}.`);
      return { positions: [] };
    }
    const token = input.token.toLowerCase();
    const tokenId = makeTokenId(input.chain, token);
    const limit = Math.max(1, input.limit ?? 200);
    const maxPages = input.maxPages ?? 3;
    const ctx: AlchemyCtx = {
      url: `https://${net}.g.alchemy.com/v2/${key}`,
      key,
      notes,
      gapMs: input.rateLimitMs ?? DEFAULT_ALCHEMY_GAP_MS,
      ...(input.retryMs ? { retryMs: input.retryMs } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    };

    const isContract = new Map<string, boolean>();
    const positions: WalletPosition[] = [];
    const seen = new Set<string>();
    let launchMs: number | undefined;
    let pageKey: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const answer = (await alchemyPost(ctx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'alchemy_getAssetTransfers',
        params: [
          {
            fromBlock: '0x0',
            toBlock: 'latest',
            contractAddresses: [token],
            category: ['erc20'],
            order: 'asc',
            withMetadata: true,
            excludeZeroValue: true,
            maxCount: ALCHEMY_PAGE_COUNT,
            ...(pageKey ? { pageKey } : {}),
          },
        ],
      })) as { result?: { transfers?: unknown; pageKey?: unknown }; error?: { message?: unknown } } | undefined;
      if (answer === undefined) break;
      if (answer?.error) {
        notes.push(`Alchemy said "${redact(String(answer.error.message ?? 'unknown error'), key).slice(0, 160)}".`);
        break;
      }
      const transfers = answer?.result?.transfers;
      if (!Array.isArray(transfers)) {
        notes.push('Alchemy alchemy_getAssetTransfers returned an unexpected payload (no result.transfers array).');
        break;
      }

      const rows = (transfers as AlchemyTransfer[]).flatMap((row) => {
        const from = lower(row.from);
        const to = lower(row.to);
        const stamp = typeof row.metadata?.blockTimestamp === 'string' ? Date.parse(row.metadata.blockTimestamp) : Number.NaN;
        return from && to && Number.isFinite(stamp) ? [{ from, to, ms: stamp }] : [];
      });
      // Code for every distinct sender and recipient, one batch per page. Zero and burn addresses need none.
      await alchemyCodeBatch(
        ctx,
        rows.flatMap((r) => [r.from, r.to]).filter((a) => !isZeroAddress(a) && !isEvmBurnAddress(a)),
        isContract,
      );
      for (const row of rows) {
        if (isZeroAddress(row.from) || isEvmBurnAddress(row.from)) continue; // a mint
        if (isContract.get(row.from) !== true || isContract.get(row.to) !== false) continue;
        if (row.to === token || isZeroAddress(row.to) || isEvmBurnAddress(row.to)) continue;
        launchMs ??= row.ms;
        if (seen.has(row.to) || labelIsExcluded(lookupEvmAddress(row.to)?.label)) continue;
        seen.add(row.to);
        positions.push({
          wallet: row.to,
          chain: input.chain,
          tokenId,
          role: 'early-buyer',
          firstBuyAt: new Date(row.ms).toISOString(),
          minutesAfterLaunch: Math.max(0, (row.ms - launchMs) / 60_000),
          rank: positions.length + 1,
        });
        if (positions.length >= limit) break;
      }
      const next = answer.result?.pageKey;
      pageKey = typeof next === 'string' && next ? next : undefined;
      if (positions.length >= limit || !pageKey) break;
    }
    if (launchMs === undefined) {
      notes.push(`no buy (contract to EOA transfer) found for ${token} in the pages read.`);
      return { positions };
    }
    return { positions, launchedAt: new Date(launchMs).toISOString() };
  } catch (error) {
    notes.push(`Alchemy early buyers failed: ${errorText(error, key)}`);
    return { positions: [] };
  }
}

export interface EvmActivityInput extends HistoryOptions {
  chain: Chain;
  wallet: string;
  etherscanApiKey: string;
  /** The window ends here (default: now) and starts `windowDays` earlier. */
  until?: Date;
  windowDays?: number;
  /** Etherscan pages read, 1000 transfers each. */
  maxPages?: number;
}

/**
 * How many distinct tokens an EVM wallet received in a window: the
 * denominator for its hit rate.
 *
 * The window is anchored on purpose (`until`), not "the last year": the
 * winners are from an era, and a wallet's volume today says nothing about how
 * selective it was then. Block bounds come from `getblocknobytime`, then the
 * transfers are read oldest first. Counts every token received (`to` is the
 * wallet), airdropped spam included, so an airdrop-heavy wallet reads as a
 * sprayer: the error is toward exclusion. `truncated` means the page cap hit
 * and the count is a floor.
 */
export async function fetchEvmWalletActivity(input: EvmActivityInput): Promise<WalletActivity | undefined> {
  const { notes } = input;
  const key = input.etherscanApiKey.trim();
  if (!key && evmHistoryNeedsKey(input.chain)) {
    notes.push('activity not read: ETHERSCAN_API_KEY is not set.');
    return undefined;
  }
  const wallet = input.wallet.toLowerCase();
  const windowDays = input.windowDays ?? 365;
  const until = input.until ?? new Date();
  const sinceSeconds = Math.floor(until.getTime() / 1000) - windowDays * 86_400;
  const untilSeconds = Math.floor(until.getTime() / 1000);
  const ctx: EtherscanContext = { ...input, key };

  const block = (timestamp: number, closest: 'before' | 'after'): Promise<string | undefined> => {
    const memoKey = `${input.chain}|${timestamp}|${closest}`;
    const hit = BLOCK_MEMO.get(memoKey);
    if (hit) return hit;
    const lookup = (async () => {
      const result = await etherscan(ctx, { module: 'block', action: 'getblocknobytime', timestamp: String(timestamp), closest });
      // Etherscan answers a bare string; Blockscout wraps it as {blockNumber}.
      const value = typeof result === 'object' && result !== null && 'blockNumber' in result ? (result as { blockNumber: unknown }).blockNumber : result;
      return typeof value === 'string' && /^\d+$/.test(value) ? value : undefined;
    })();
    BLOCK_MEMO.set(memoKey, lookup);
    // A failed lookup is not remembered: the next wallet may succeed.
    void lookup.then((v) => {
      if (v === undefined) BLOCK_MEMO.delete(memoKey);
    });
    return lookup;
  };
  const startblock = await block(sinceSeconds, 'after');
  const endblock = await block(untilSeconds, 'before');
  if (startblock === undefined || endblock === undefined) {
    notes.push(`activity not read for ${wallet}: could not resolve the window to blocks.`);
    return undefined;
  }

  const maxPages = input.maxPages ?? 5;
  const tokens = new Set<string>();
  // The co-trading fingerprint: first block each token came in. Rows are read
  // ascending, so the first sighting is the first buy.
  const firstBuys: Record<string, number> = {};
  let truncated = false;
  for (let page = 1; page <= maxPages; page++) {
    const rows = await etherscan(ctx, {
      module: 'account',
      action: 'tokentx',
      address: wallet,
      startblock,
      endblock,
      page: String(page),
      offset: String(ETHERSCAN_PAGE_SIZE),
      sort: 'asc',
    });
    if (!Array.isArray(rows)) {
      // A later page failing leaves a floor; the first failing leaves nothing to report.
      if (page === 1) return undefined;
      truncated = true;
      break;
    }
    for (const row of rows as TokenTx[]) {
      const contract = lower(row.contractAddress);
      if (contract && lower(row.to) === wallet) {
        tokens.add(contract);
        const blockNumber = Number(row.blockNumber);
        if (Number.isFinite(blockNumber) && !(contract in firstBuys && firstBuys[contract]! <= blockNumber)) firstBuys[contract] = blockNumber;
      }
    }
    // Past the spray ceiling the wallet is excluded whatever else it holds: stop spending requests.
    if (tokens.size > MAX_TOKENS_TRADED) {
      truncated = true;
      break;
    }
    if (rows.length < ETHERSCAN_PAGE_SIZE) break;
    if (page === maxPages) truncated = true;
  }
  return {
    wallet: input.wallet,
    chain: input.chain,
    tokensTraded: tokens.size,
    windowDays,
    measuredAt: new Date().toISOString(),
    truncated,
    // Past the spray ceiling the wallet is excluded anyway: no fingerprint to keep.
    ...(tokens.size <= MAX_TOKENS_TRADED ? { firstBuys } : {}),
  };
}

// ---------------------------------------------------------------- Helius

/** Token balance entry of a transaction's meta; only the fields read here. */
interface TokenBalance {
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
}

/** One entry of `result.data` in `transactionDetails: "full"` mode. */
export interface HeliusTx {
  blockTime?: number | null;
  transaction?: { message?: { accountKeys?: (string | { pubkey?: string })[] } };
  meta?: { err?: unknown; preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[] } | null;
}

interface HeliusPage {
  data?: HeliusTx[];
  paginationToken?: string | null;
}

interface HeliusContext extends HistoryOptions {
  heliusApiKey: string;
  transport?: RpcTransport;
}

function heliusClient(ctx: HeliusContext): RpcClient {
  return new RpcClient({
    endpoints: [`${HELIUS_RPC_URL}?api-key=${ctx.heliusApiKey}`],
    transport: ctx.transport ?? new HttpRpcTransport({ ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}) }),
    logger: silentLogger,
    // Full-mode pages are large; the public default of 10 s is too tight.
    timeoutMs: ctx.timeoutMs ?? 45_000,
    rateLimitMs: ctx.rateLimitMs ?? 150,
    attempts: 2,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
}

/** Sum of a mint's balances owned by one wallet, raw units. Undefined entries count as 0. */
function ownedAmount(balances: readonly TokenBalance[] | undefined, mint: string, owner: string): bigint {
  let total = 0n;
  for (const entry of balances ?? []) {
    if (entry.mint === mint && entry.owner === owner) total += safeBigInt(entry.uiTokenAmount?.amount) ?? 0n;
  }
  return total;
}

function feePayer(tx: HeliusTx): string | undefined {
  const first = tx.transaction?.message?.accountKeys?.[0];
  return typeof first === 'string' ? first : first?.pubkey;
}

/**
 * The buyer of `mint` in a transaction: the fee payer, when its own balance of
 * the mint rose. A swap's signer is the buyer; a transfer to someone else is
 * not a buy, and a relayed swap (someone else paying the fee) is missed
 * rather than misattributed.
 */
export function solanaBuyer(tx: HeliusTx, mint: string): string | undefined {
  if (tx.meta?.err) return undefined;
  const payer = feePayer(tx);
  if (!payer) return undefined;
  const before = ownedAmount(tx.meta?.preTokenBalances, mint, payer);
  const after = ownedAmount(tx.meta?.postTokenBalances, mint, payer);
  return after > before ? payer : undefined;
}

/** Every mint whose balance owned by `wallet` rose in the transaction. */
export function solanaMintsGained(tx: HeliusTx, wallet: string): string[] {
  if (tx.meta?.err) return [];
  const mints = new Set<string>();
  for (const entry of tx.meta?.postTokenBalances ?? []) if (entry.owner === wallet && entry.mint) mints.add(entry.mint);
  return [...mints].filter((mint) => ownedAmount(tx.meta?.postTokenBalances, mint, wallet) > ownedAmount(tx.meta?.preTokenBalances, mint, wallet));
}

async function heliusPage(
  client: RpcClient,
  ctx: HeliusContext,
  address: string,
  options: Record<string, unknown>,
): Promise<HeliusPage | undefined> {
  const attempt = await client.tryCall<HeliusPage>('getTransactionsForAddress', [
    address,
    { transactionDetails: 'full', maxSupportedTransactionVersion: HELIUS_MAX_TX_VERSION, ...options },
  ]);
  if (!attempt.ok) {
    ctx.notes.push(`Helius getTransactionsForAddress failed: ${errorText(attempt.error, ctx.heliusApiKey)}`);
    return undefined;
  }
  if (!attempt.value || !Array.isArray(attempt.value.data)) {
    ctx.notes.push('Helius getTransactionsForAddress returned an unexpected payload (no result.data array).');
    return undefined;
  }
  return attempt.value;
}

export interface SolanaEarlyBuyersInput extends HistoryOptions {
  mint: string;
  heliusApiKey: string;
  transport?: RpcTransport;
  limit?: number;
  maxPages?: number;
}

/**
 * First buyers of a Solana mint, oldest transaction first, from Helius
 * `getTransactionsForAddress` (a paid-plan method, Helius-only).
 *
 * Launch is the block time of the first transaction in which anyone's balance
 * of the mint rose by their own signature. Pump.fun's creator, who buys in the
 * create transaction, is therefore rank 1: the funder rule in
 * `matchSmartMoney` is what keeps a deployer cabal from reading as alpha.
 * Programs and pools are skipped by label; the fee-payer rule already skips
 * most of them.
 */
export async function fetchSolanaEarlyBuyers(input: SolanaEarlyBuyersInput): Promise<BuyerHistory> {
  const { notes, mint } = input;
  const key = input.heliusApiKey.trim();
  if (!key) {
    notes.push('early buyers not read: HELIUS_API_KEY is not set.');
    return { positions: [] };
  }
  const ctx: HeliusContext = { ...input, heliusApiKey: key };
  const client = heliusClient(ctx);
  const limit = Math.max(1, input.limit ?? 200);
  const tokenId = makeTokenId('solana', mint);

  const positions: WalletPosition[] = [];
  const seen = new Set<string>();
  let launchSeconds: number | undefined;
  let paginationToken: string | undefined;
  for (let page = 0; page < (input.maxPages ?? 10); page++) {
    const result = await heliusPage(client, ctx, mint, {
      sortOrder: 'asc',
      limit: HELIUS_BUYER_PAGE_LIMIT,
      filters: { status: 'succeeded' },
      ...(paginationToken ? { paginationToken } : {}),
    });
    if (!result) break;
    for (const tx of result.data ?? []) {
      const buyer = solanaBuyer(tx, mint);
      const seconds = tx.blockTime ?? undefined;
      if (!buyer || seconds === undefined) continue;
      launchSeconds ??= seconds;
      if (seen.has(buyer) || labelIsExcluded(lookupSolanaAddress(buyer)?.label)) continue;
      seen.add(buyer);
      positions.push({
        wallet: buyer,
        chain: 'solana',
        tokenId,
        role: 'early-buyer',
        firstBuyAt: isoFromSeconds(seconds),
        minutesAfterLaunch: Math.max(0, (seconds - launchSeconds) / 60),
        rank: positions.length + 1,
      });
      if (positions.length >= limit) break;
    }
    paginationToken = result.paginationToken ?? undefined;
    if (positions.length >= limit || !paginationToken) break;
  }
  if (launchSeconds === undefined) {
    notes.push(`no buyer found in the first transactions of ${mint}.`);
    return { positions };
  }
  return { positions, launchedAt: isoFromSeconds(launchSeconds) };
}

export interface SolanaActivityInput extends HistoryOptions {
  wallet: string;
  heliusApiKey: string;
  transport?: RpcTransport;
  /** The window ends here (default: now) and starts `windowDays` earlier. */
  until?: Date;
  windowDays?: number;
  maxPages?: number;
}

/**
 * Distinct mints a Solana wallet's balance rose in over a window: the
 * denominator for its hit rate. Anchored like the EVM read (see there), with
 * `filters.blockTime` doing the windowing and `tokenAccounts: balanceChanged`
 * so trades that touch only the wallet's token accounts are included.
 * `truncated` means the page cap hit, and the count is a floor.
 */
export async function fetchSolanaWalletActivity(input: SolanaActivityInput): Promise<WalletActivity | undefined> {
  const { notes } = input;
  const key = input.heliusApiKey.trim();
  if (!key) {
    notes.push('activity not read: HELIUS_API_KEY is not set.');
    return undefined;
  }
  const ctx: HeliusContext = { ...input, heliusApiKey: key };
  const client = heliusClient(ctx);
  const windowDays = input.windowDays ?? 365;
  const untilSeconds = Math.floor((input.until ?? new Date()).getTime() / 1000);
  const maxPages = input.maxPages ?? 3;

  const mints = new Set<string>();
  let truncated = false;
  let paginationToken: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await heliusPage(client, ctx, input.wallet, {
      sortOrder: 'asc',
      limit: HELIUS_ACTIVITY_PAGE_LIMIT,
      filters: {
        status: 'succeeded',
        tokenAccounts: 'balanceChanged',
        blockTime: { gte: untilSeconds - windowDays * 86_400, lte: untilSeconds },
      },
      ...(paginationToken ? { paginationToken } : {}),
    });
    if (!result) {
      if (page === 0) return undefined;
      truncated = true;
      break;
    }
    for (const tx of result.data ?? []) for (const mint of solanaMintsGained(tx, input.wallet)) mints.add(mint);
    paginationToken = result.paginationToken ?? undefined;
    if (!paginationToken) break;
    if (page === maxPages - 1) truncated = true;
  }
  return {
    wallet: input.wallet,
    chain: 'solana',
    tokensTraded: mints.size,
    windowDays,
    measuredAt: new Date().toISOString(),
    truncated,
  };
}

/** Chain-dispatching front for `activity`. Undefined when the chain has no reader or the read failed. */
export async function fetchWalletActivity(
  input: HistoryOptions & {
    chain: Chain;
    wallet: string;
    etherscanApiKey?: string;
    heliusApiKey?: string;
    transport?: RpcTransport;
    until?: Date;
    windowDays?: number;
  },
): Promise<WalletActivity | undefined> {
  if (input.chain === 'solana') {
    return fetchSolanaWalletActivity({ ...input, heliusApiKey: input.heliusApiKey ?? '' });
  }
  if (ETHERSCAN_CHAIN_IDS[input.chain] !== undefined || BLOCKSCOUT_API_URLS[input.chain] !== undefined) {
    return fetchEvmWalletActivity({ ...input, etherscanApiKey: input.etherscanApiKey ?? '' });
  }
  input.notes.push(`no wallet-activity reader for ${input.chain}.`);
  return undefined;
}

// ---------------------------------------------------------------- Solana holders

export interface SolanaTopHoldersInput extends HistoryOptions {
  mint: string;
  /** A standard Solana JSON-RPC endpoint (`getTokenLargestAccounts`, `getMultipleAccounts`). */
  rpcUrl: string;
  transport?: RpcTransport;
  /** Pool addresses (from DexScreener) to skip: a pool is a holder only by accident. */
  pools?: readonly string[];
}

/**
 * Current top holders of a Solana mint, by wallet. Uses the same reads as the
 * analyser (largest accounts, resolved to owners and summed per owner), then
 * drops pools, protocol authorities, burn addresses and exchanges: none of
 * those is a person to learn from. A token account whose owner could not be
 * resolved is skipped too, since its address is not a wallet.
 */
export async function fetchSolanaTopHolders(input: SolanaTopHoldersInput): Promise<WalletPosition[]> {
  const { notes, mint } = input;
  const client = new RpcClient({
    endpoints: [input.rpcUrl],
    transport: input.transport ?? new HttpRpcTransport({ ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}) }),
    logger: silentLogger,
    timeoutMs: input.timeoutMs ?? 15_000,
    rateLimitMs: input.rateLimitMs ?? 150,
    attempts: 2,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const largest = await client.tryCall<{ value?: LargestAccount[] }>('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]);
  if (!largest.ok) {
    notes.push(`getTokenLargestAccounts failed: ${describe(largest.error)}`);
    return [];
  }
  const accounts = (largest.value?.value ?? []).filter((entry) => typeof entry.address === 'string');
  const owners = await resolveOwners(
    client,
    accounts.map((entry) => entry.address as string),
    notes,
    silentLogger,
  );
  const pools = new Set(input.pools ?? []);
  const tokenId = makeTokenId('solana', mint);
  const positions: WalletPosition[] = [];
  const buckets = [...bucketByOwner(accounts, owners).values()].sort((a, b) => (b.raw > a.raw ? 1 : b.raw < a.raw ? -1 : 0));
  for (const bucket of buckets) {
    if (bucket.unresolved || pools.has(bucket.owner) || bucket.tokenAccounts.some((account) => pools.has(account))) continue;
    const label = lookupSolanaAddress(bucket.owner)?.label;
    if (labelIsExcluded(label) || label?.startsWith('cex:')) continue;
    positions.push({ wallet: bucket.owner, chain: 'solana', tokenId, role: 'top-holder', rank: positions.length + 1 });
  }
  return positions;
}
