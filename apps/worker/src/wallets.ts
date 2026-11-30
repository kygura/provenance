/**
 * `cli.ts wallets <sub>`: the manual side of the wallet crossover
 * (docs/wallets.md). Import the winners, backfill who bought them early,
 * measure how much else those wallets bought, rank, show.
 *
 * Never part of a scheduled run: it spends explorer and RPC quota, so it only
 * runs when someone types it. Each step is idempotent and `--dry-run` computes
 * and prints without writing.
 *
 * Network reads go through injected functions (`WalletsDeps`) so the tests run
 * offline; the real ones are `createPairFetcher` (DexScreener) and the
 * fetchers in `@provenance/chain/history`.
 */
import { readFile } from 'node:fs/promises';
import {
  type AppConfig,
  type Chain,
  type ProvenanceStore,
  type TrackedWallet,
  type WalletActivity,
  type WalletPosition,
  type WinnerToken,
  MAX_TOKENS_TRADED,
  MIN_WINNERS_HIT,
  isEvm,
  normalizeChain,
  rankWallets,
  shortAddress,
  silentLogger,
  tokenId,
  walletKey,
  preferredChain,
} from '@provenance/core';
import {
  ETHERSCAN_CHAIN_IDS,
  fetchEvmEarlyBuyers,
  fetchSolanaEarlyBuyers,
  fetchSolanaTopHolders,
  fetchWalletActivity,
  HttpRpcTransport,
  labelIsExcluded,
  lookupAddress,
  RpcClient,
} from '@provenance/chain';
import { evmHistoryNeedsKey, fetchEvmEarlyBuyersAlchemy, getRequestCounts, resetHistoryState } from '@provenance/chain/history';
import { lookupFirstFunders } from '@provenance/chain/explorer';
import { findHubFunders } from '@provenance/chain/evm';
import { Budget } from '@provenance/chain/rpc';
import { parseDexScreenerPairs } from '@provenance/sources';
import type { PairFetcher } from './outcomes';

/** An activity row older than this is measured again. */
export const ACTIVITY_MAX_AGE_DAYS = 30;
export const DEFAULT_ACTIVITY_MAX = 300;
export const DEFAULT_BACKFILL_LIMIT = 200;
export const DEFAULT_SHOW_TOP = 50;
/** `wallets rank` prints this many. */
export const RANK_PRINT_TOP = 25;
/** The activity window runs this many days past the newest winner's launch. */
export const ACTIVITY_TAIL_DAYS = 30;
export const ACTIVITY_WINDOW_DAYS = 365;

export interface WalletsDeps {
  fetchPairs: PairFetcher;
  history: {
    fetchEvmEarlyBuyers: typeof fetchEvmEarlyBuyers;
    fetchEvmEarlyBuyersAlchemy: typeof fetchEvmEarlyBuyersAlchemy;
    fetchSolanaEarlyBuyers: typeof fetchSolanaEarlyBuyers;
    fetchSolanaTopHolders: typeof fetchSolanaTopHolders;
    fetchWalletActivity: typeof fetchWalletActivity;
  };
  /**
   * Which of `addresses` (lowercase) hold contract code on `chain`. Optional:
   * the real run falls back to `eth_getCode` over the configured RPC. Must not
   * throw; an address it cannot decide is left out.
   */
  isContract?: (chain: Chain, addresses: readonly string[]) => Promise<Set<string>>;
  /** `wallets funders`: wallet -> first funder, as `lookupFirstFunders` returns it. Defaults to Etherscan. */
  lookupFunders?: (chain: Chain, addresses: readonly string[], notes: string[]) => Promise<Map<string, string | undefined>>;
  /** `wallets funders`: which funders serve everyone (exchanges, bridges, busy EOAs). Defaults to `findHubFunders` over RPC. */
  hubFunders?: (chain: Chain, funders: ReadonlyMap<string, string | undefined>) => Promise<Set<string>>;
}

/** Wallets per `eth_getCode` batch. */
const CODE_CHECK_BATCH = 50;

/**
 * Contracts among `addresses`, by `eth_getCode` through the same RPC client
 * the analyser uses (RPC_ETHEREUM / RPC_BASE, else the public defaults). A
 * failed call or batch decides nothing: the wallet stays in the normal path.
 * EIP-7702 delegated accounts (code `0xef0100…`) are still someone's EOA.
 */
export async function rpcContractCheck(app: AppConfig, chain: Chain, addresses: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const table = app.rpc as unknown as Record<string, string[] | undefined>;
  const endpoints = table[chain] ?? [];
  if (endpoints.length === 0 || addresses.length === 0) return found;
  const client = new RpcClient({
    endpoints,
    transport: new HttpRpcTransport(),
    logger: silentLogger,
    timeoutMs: 15_000,
    rateLimitMs: 150,
    attempts: 2,
  });
  for (let i = 0; i < addresses.length; i += CODE_CHECK_BATCH) {
    const batch = addresses.slice(i, i + CODE_CHECK_BATCH);
    try {
      const results = await client.callMany(batch.map((address) => ({ method: 'eth_getCode', params: [address, 'latest'] })));
      batch.forEach((address, index) => {
        const code = results[index]?.result;
        if (typeof code === 'string' && code !== '0x' && code !== '0x0' && !code.toLowerCase().startsWith('0xef0100')) found.add(address);
      });
    } catch {
      // The check is an optimisation; never block on it.
    }
  }
  return found;
}

export const realHistory: WalletsDeps['history'] = {
  fetchEvmEarlyBuyers,
  fetchEvmEarlyBuyersAlchemy,
  fetchSolanaEarlyBuyers,
  fetchSolanaTopHolders,
  fetchWalletActivity,
};

export interface WalletsContext {
  app: AppConfig;
  store: ProvenanceStore;
  deps: WalletsDeps;
  print: (line: string) => void;
  dryRun: boolean;
  now?: Date;
}

export interface WalletsFlags {
  token?: string;
  limit?: number;
  max?: number;
  top?: number;
  wallet?: string;
  /** activity: re-measure wallets whose row is still fresh. */
  refresh?: boolean;
}

/** `wallets funders` traces this many tracked wallets by default. */
export const DEFAULT_FUNDERS_TOP = 10;
/** Wall-clock budget for the RPC side of the funder trace (tx senders, hub check). */
const FUNDERS_BUDGET_MS = 180_000;

const SOLANA_SKIP = 'solana skipped: HELIUS_API_KEY not set';
const BASE_ACTIVITY_SKIP = 'base: activity not measured (Base wallets stay unranked)';

/** One line: approximate explorer requests this command sent, per host. */
function printRequestCounts(print: (line: string) => void): void {
  const counts = getRequestCounts();
  print(`explorer requests (approx): etherscan ${counts.etherscan}, blockscout ${counts.blockscout}, alchemy ${counts.alchemy}`);
}

/** Which key a chain needs, and whether we have it. Undefined = no reader for that chain at all. */
function keyStatus(app: AppConfig, chain: Chain): { ok: boolean; message: string } | undefined {
  if (chain === 'solana') return { ok: Boolean(app.heliusApiKey?.trim()), message: SOLANA_SKIP };
  if (ETHERSCAN_CHAIN_IDS[chain] !== undefined) {
    // Base is read through Alchemy when its key is set, else from Blockscout, which needs no key.
    const alchemy = chain === 'base' && Boolean(app.alchemyApiKey?.trim());
    return { ok: alchemy || !evmHistoryNeedsKey(chain) || Boolean(app.etherscanApiKey?.trim()), message: `${chain} skipped: ETHERSCAN_API_KEY not set` };
  }
  return undefined;
}

/** Prints each skip reason once, however many tokens or wallets it covers. */
class SkipOnce {
  private readonly seen = new Set<string>();
  constructor(private readonly print: (line: string) => void) {}
  say(message: string): void {
    if (this.seen.has(message)) return;
    this.seen.add(message);
    this.print(message);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------- DexScreener

export interface TokenLookup {
  symbol: string;
  /** Pool addresses on `chain` that quote this token. EVM: real contract addresses only (not v4 pool ids). */
  pools: string[];
}

/** DexScreener's view of one token on one chain, or undefined when it lists no pair. */
export async function lookupToken(fetchPairs: PairFetcher, chain: Chain, address: string): Promise<TokenLookup | undefined> {
  const rows = parseDexScreenerPairs(await fetchPairs([address])).filter(
    (row) => row.chain === chain && (isEvm(chain) ? row.tokenAddress.toLowerCase() === address.toLowerCase() : row.tokenAddress === address),
  );
  const first = rows[0];
  if (!first) return undefined;
  const pools = rows
    .map((row) => row.pair.pairAddress)
    .filter((pool): pool is string => typeof pool === 'string' && (!isEvm(chain) || /^0x[0-9a-fA-F]{40}$/.test(pool)))
    .map((pool) => (isEvm(chain) ? pool.toLowerCase() : pool));
  return { symbol: first.symbol, pools: [...new Set(pools)] };
}

// ---------------------------------------------------------------- import

interface ImportRow {
  chain?: unknown;
  address?: unknown;
  symbol?: unknown;
  launchedAt?: unknown;
  note?: unknown;
}

/**
 * `wallets import <file>`. The list was drafted from memory, so every entry is
 * checked against DexScreener: an address that lists no pair, or lists under a
 * different symbol, is refused rather than saved as a winner it is not.
 */
export async function walletsImport(ctx: WalletsContext, file: string | undefined): Promise<number> {
  if (!file) {
    ctx.print('error: wallets import needs a file: `wallets import <file.json>`');
    return 2;
  }
  let rows: ImportRow[];
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('expected a JSON array');
    rows = parsed as ImportRow[];
  } catch (error) {
    ctx.print(`error: cannot read ${file}: ${errorMessage(error)}`);
    return 2;
  }
  const now = (ctx.now ?? new Date()).toISOString();
  const accepted: WinnerToken[] = [];
  let skipped = 0;
  for (const row of rows) {
    const chain = normalizeChain(typeof row.chain === 'string' ? row.chain : undefined);
    const address = typeof row.address === 'string' ? row.address.trim() : '';
    const symbol = typeof row.symbol === 'string' ? row.symbol.trim() : '';
    if (chain === 'unknown' || !address || !symbol) {
      ctx.print(`skip ${String(row.symbol ?? row.address)}: needs chain, address and symbol`);
      skipped += 1;
      continue;
    }
    let found: TokenLookup | undefined;
    try {
      found = await lookupToken(ctx.deps.fetchPairs, chain, address);
    } catch (error) {
      ctx.print(`skip ${symbol} ${chain}:${shortAddress(address, 6, 4)}: DexScreener lookup failed: ${errorMessage(error)}`);
      skipped += 1;
      continue;
    }
    if (!found) {
      ctx.print(`skip ${symbol} ${chain}:${shortAddress(address, 6, 4)}: DexScreener lists no pair for that address`);
      skipped += 1;
      continue;
    }
    // DexScreener writes some tickers with a cashtag ("$WIF", "$michi").
    const bare = (s: string) => s.trim().replace(/^\$/, '').toLowerCase();
    if (bare(found.symbol) !== bare(symbol)) {
      ctx.print(`skip ${symbol} ${chain}:${shortAddress(address, 6, 4)}: DexScreener says that address is ${found.symbol}`);
      skipped += 1;
      continue;
    }
    accepted.push({
      tokenId: tokenId(chain, address),
      chain,
      address,
      symbol,
      ...(typeof row.launchedAt === 'string' ? { launchedAt: row.launchedAt } : {}),
      addedAt: now,
      ...(typeof row.note === 'string' ? { note: row.note } : {}),
    });
  }
  if (!ctx.dryRun) await ctx.store.saveWinners(accepted);
  ctx.print(`${ctx.dryRun ? 'dry run: would import' : 'imported'} ${accepted.length} winner(s), ${skipped} skipped`);
  return accepted.length === 0 && rows.length > 0 ? 1 : 0;
}

// ---------------------------------------------------------------- backfill

/**
 * `wallets backfill [--token <id>] [--limit N]`: early buyers (and, on
 * Solana, current top holders) of each winner that has no positions yet. The
 * first buy also gives the winner its launch time.
 */
export async function walletsBackfill(ctx: WalletsContext, flags: WalletsFlags): Promise<number> {
  const { app, store, print } = ctx;
  const winners = await store.listWinners();
  let targets: WinnerToken[];
  if (flags.token) {
    const wanted = flags.token.toLowerCase();
    targets = winners.filter((w) => w.tokenId.toLowerCase() === wanted);
    if (targets.length === 0) {
      print(`error: ${flags.token} is not on the winners list; run \`wallets import\` first`);
      return 2;
    }
  } else {
    const have = new Set((await store.listWalletPositions()).map((p) => p.tokenId));
    targets = winners.filter((w) => !have.has(w.tokenId));
  }
  if (targets.length === 0) {
    print('nothing to backfill: every winner already has positions (use --token <id> to redo one)');
    return 0;
  }
  const limit = flags.limit ?? DEFAULT_BACKFILL_LIMIT;
  const skip = new SkipOnce(print);
  resetHistoryState();
  let done = 0;
  for (const winner of targets) {
    const keys = keyStatus(app, winner.chain);
    if (!keys) {
      skip.say(`${winner.chain} skipped: no early-buyer reader for this chain`);
      continue;
    }
    if (!keys.ok) {
      skip.say(keys.message);
      continue;
    }
    const notes: string[] = [];
    const positions: WalletPosition[] = [];
    let launchedAt: string | undefined;
    try {
      const token = await lookupToken(ctx.deps.fetchPairs, winner.chain, winner.address);
      if (winner.chain === 'solana') {
        const early = await ctx.deps.history.fetchSolanaEarlyBuyers({
          mint: winner.address,
          heliusApiKey: app.heliusApiKey ?? '',
          notes,
          limit,
        });
        positions.push(...early.positions);
        launchedAt = early.launchedAt;
        const rpc = app.rpc.solana[0];
        if (rpc) {
          positions.push(
            ...(await ctx.deps.history.fetchSolanaTopHolders({ mint: winner.address, rpcUrl: rpc, notes, pools: token?.pools ?? [] })),
          );
        } else notes.push('top holders not read: no Solana RPC endpoint configured.');
      } else if (winner.chain === 'base' && app.alchemyApiKey?.trim()) {
        const early = await ctx.deps.history.fetchEvmEarlyBuyersAlchemy({
          chain: winner.chain,
          token: winner.address,
          alchemyApiKey: app.alchemyApiKey,
          notes,
          limit,
        });
        positions.push(...early.positions);
        launchedAt = early.launchedAt;
      } else {
        const early = await ctx.deps.history.fetchEvmEarlyBuyers({
          chain: winner.chain,
          token: winner.address,
          pools: token?.pools ?? [],
          etherscanApiKey: app.etherscanApiKey ?? '',
          notes,
          limit,
        });
        positions.push(...early.positions);
        launchedAt = early.launchedAt;
      }
    } catch (error) {
      notes.push(`failed: ${errorMessage(error)}`);
    }
    const early = positions.filter((p) => p.role === 'early-buyer').length;
    print(`${winner.symbol} ${winner.tokenId}: ${early} early buyer(s), ${positions.length - early} top holder(s)${launchedAt ? `, launched ${launchedAt}` : ''}`);
    for (const note of notes) print(`  note: ${note}`);
    if (positions.length === 0) continue;
    done += 1;
    if (ctx.dryRun) continue;
    await store.saveWalletPositions(positions);
    if (launchedAt && !winner.launchedAt) await store.saveWinners([{ ...winner, launchedAt }]);
  }
  print(`${ctx.dryRun ? 'dry run: ' : ''}backfilled ${done} of ${targets.length} winner(s)${ctx.dryRun ? '; nothing written' : ''}`);
  printRequestCounts(print);
  return 0;
}

// ---------------------------------------------------------------- activity

/** Distinct winners per wallet, from stored positions, for wallets worth measuring. */
interface Candidate {
  wallet: string;
  chain: Chain;
  hits: number;
  /** Latest winner entry (ms): its first buy, else that winner's launch. NaN when neither is known. */
  lastEntry: number;
}

function candidateWallets(positions: readonly WalletPosition[], winners: ReadonlyMap<string, WinnerToken>): Candidate[] {
  const byKey = new Map<string, { wallet: string; chain: Chain; tokens: Set<string>; lastEntry: number }>();
  for (const p of positions) {
    const winner = winners.get(p.tokenId);
    if (!winner) continue;
    const key = walletKey(p.chain, p.wallet);
    const entry = byKey.get(key) ?? { wallet: p.wallet, chain: p.chain, tokens: new Set<string>(), lastEntry: Number.NaN };
    entry.chain = preferredChain(entry.chain, p.chain);
    entry.tokens.add(p.tokenId);
    const at = Date.parse(p.firstBuyAt ?? winner.launchedAt ?? '');
    if (Number.isFinite(at) && !(at <= entry.lastEntry)) entry.lastEntry = at;
    byKey.set(key, entry);
  }
  return [...byKey.values()]
    .map((e) => ({ wallet: e.wallet, chain: e.chain, hits: e.tokens.size, lastEntry: e.lastEntry }))
    .filter((e) => e.hits >= MIN_WINNERS_HIT)
    .sort((a, b) => b.hits - a.hits || (walletKey(a.chain, a.wallet) < walletKey(b.chain, b.wallet) ? -1 : 1));
}

/**
 * The window a wallet's volume is measured over ends shortly after the newest
 * winner launched: how selective a wallet was in the era of the winners, not
 * what it does today. With no launch times known yet, it ends now.
 */
export function activityWindowEnd(winners: readonly WinnerToken[], now: Date): Date {
  const launches = winners.map((w) => (w.launchedAt ? Date.parse(w.launchedAt) : Number.NaN)).filter(Number.isFinite);
  if (launches.length === 0) return now;
  return new Date(Math.min(now.getTime(), Math.max(...launches) + ACTIVITY_TAIL_DAYS * 86_400_000));
}

/**
 * Where one wallet's activity window ends: ACTIVITY_TAIL_DAYS after its own
 * latest winner entry, so a wallet early in 2023 is judged on what it traded
 * around 2023, not on the era of the newest winner. Rounded up to a UTC day so
 * wallets ending the same day share one cached block lookup; never past now.
 * Without a known entry time it falls back to the global window.
 */
export function walletWindowEnd(lastEntry: number, winners: readonly WinnerToken[], now: Date): Date {
  if (!Number.isFinite(lastEntry)) return activityWindowEnd(winners, now);
  const end = Math.ceil((lastEntry + ACTIVITY_TAIL_DAYS * 86_400_000) / 86_400_000) * 86_400_000;
  return new Date(Math.min(now.getTime(), end));
}

/** `wallets activity [--max N] [--refresh]`: the denominator for every wallet that hit enough winners. */
export async function walletsActivity(ctx: WalletsContext, flags: WalletsFlags): Promise<number> {
  const { app, store, print } = ctx;
  const now = ctx.now ?? new Date();
  const [winners, positions, existing] = await Promise.all([store.listWinners(), store.listWalletPositions(), store.listWalletActivity()]);
  const fresh = new Map<string, WalletActivity>();
  // --refresh re-measures everything, e.g. after the window rule changed.
  for (const a of flags.refresh ? [] : existing) {
    // An EVM row read before fingerprints existed is re-read once, so `rank`
    // can check it for co-trading. Spray and contract rows never get one.
    const needsFingerprint = isEvm(a.chain) && !a.firstBuys && a.tokensTraded <= MAX_TOKENS_TRADED;
    if (!needsFingerprint && now.getTime() - Date.parse(a.measuredAt) < ACTIVITY_MAX_AGE_DAYS * 86_400_000) fresh.set(walletKey(a.chain, a.wallet), a);
  }
  const wanted = candidateWallets(positions, new Map(winners.map((w) => [w.tokenId, w] as const))).filter((c) => !fresh.has(walletKey(c.chain, c.wallet)));
  // Known infrastructure (exchange, router, pool, burn) is excluded by rank anyway: no request for it.
  const candidates = wanted.filter((c) => infrastructureReason(c.wallet, c.chain) === undefined);
  if (wanted.length > candidates.length) print(`dropped ${wanted.length - candidates.length} known excluded wallet(s) before any request`);
  const todo = candidates.slice(0, Math.max(0, flags.max ?? DEFAULT_ACTIVITY_MAX));
  if (todo.length === 0) {
    print(`nothing to measure: no wallet with ${MIN_WINNERS_HIT}+ winners lacks a recent activity row`);
    return 0;
  }
  const skip = new SkipOnce(print);
  const rows: WalletActivity[] = [];
  let failed = 0;
  let skipped = 0;
  resetHistoryState();

  // Contracts (MEV bots, routers) are not people to learn from. One batched
  // eth_getCode per chain over RPC; if it fails, every wallet takes the normal path.
  const contracts = new Set<string>();
  const check = ctx.deps.isContract ?? ((chain: Chain, addresses: readonly string[]) => rpcContractCheck(app, chain, addresses));
  for (const chain of new Set(todo.map((c) => c.chain))) {
    if (!isEvm(chain) || chain === 'base' || !keyStatus(app, chain)?.ok) continue;
    const addresses = todo.filter((c) => c.chain === chain).map((c) => c.wallet.toLowerCase());
    try {
      for (const address of await check(chain, addresses)) contracts.add(walletKey(chain, address));
    } catch {
      // never block on it
    }
  }
  let contractRows = 0;

  for (const candidate of todo) {
    if (candidate.chain === 'base') {
      // Base early buyers are read from the chain, which has no per-wallet history: no request, no row.
      skip.say(BASE_ACTIVITY_SKIP);
      skipped += 1;
      continue;
    }
    const keys = keyStatus(app, candidate.chain);
    if (!keys || !keys.ok) {
      skip.say(keys ? keys.message : `${candidate.chain} skipped: no activity reader for this chain`);
      skipped += 1;
      continue;
    }
    if (contracts.has(walletKey(candidate.chain, candidate.wallet.toLowerCase()))) {
      // `excludedReason` is derived inside rankWallets (core), which this change
      // does not touch, so the row carries a marker rankWallets already acts on:
      // a count past MAX_TOKENS_TRADED lands the wallet in `excluded` (reason
      // `spray`). `truncated` says the number is not a real count.
      rows.push({ wallet: candidate.wallet, chain: candidate.chain, tokensTraded: MAX_TOKENS_TRADED + 1, windowDays: ACTIVITY_WINDOW_DAYS, measuredAt: now.toISOString(), truncated: true });
      contractRows += 1;
      continue;
    }
    const notes: string[] = [];
    let row: WalletActivity | undefined;
    try {
      row = await ctx.deps.history.fetchWalletActivity({
        chain: candidate.chain,
        wallet: candidate.wallet,
        ...(app.etherscanApiKey ? { etherscanApiKey: app.etherscanApiKey } : {}),
        ...(app.heliusApiKey ? { heliusApiKey: app.heliusApiKey } : {}),
        notes,
        until: walletWindowEnd(candidate.lastEntry, winners, now),
        windowDays: ACTIVITY_WINDOW_DAYS,
      });
    } catch (error) {
      notes.push(`failed: ${errorMessage(error)}`);
    }
    if (!row) {
      failed += 1;
      print(`${candidate.chain}:${shortAddress(candidate.wallet, 6, 4)}: not measured${notes.length > 0 ? ` (${notes[notes.length - 1]})` : ''}`);
      continue;
    }
    rows.push(row);
    if (row.truncated) print(`${candidate.chain}:${shortAddress(candidate.wallet, 6, 4)}: ${row.tokensTraded}+ tokens (page cap hit; a floor)`);
  }
  if (!ctx.dryRun && rows.length > 0) await store.saveWalletActivity(rows);
  print(
    `${ctx.dryRun ? 'dry run: ' : ''}measured ${rows.length} of ${todo.length} wallet(s)` +
      `${contractRows > 0 ? `, ${contractRows} contract(s) recorded as excluded without an explorer call` : ''}` +
      `${skipped > 0 ? `, ${skipped} skipped` : ''}${failed > 0 ? `, ${failed} failed` : ''}${ctx.dryRun ? '; nothing written' : ''}`,
  );
  printRequestCounts(print);
  return 0;
}

// ---------------------------------------------------------------- rank / show

/** A reason when the wallet is infrastructure (exchange, router, pool, burn), else undefined. */
export function infrastructureReason(wallet: string, chain: Chain): string | undefined {
  const label = lookupAddress(chain, wallet)?.label;
  if (!label) return undefined;
  return labelIsExcluded(label) || label.startsWith('cex:') || label === 'burn' ? label : undefined;
}

function pad(value: string | number, width: number): string {
  return String(value).padEnd(width);
}

export function trackedTable(list: readonly TrackedWallet[]): string[] {
  const head = `${pad('#', 3)}${pad('status', 11)}${pad('score', 8)}${pad('hits', 6)}${pad('traded', 8)}${pad('rate', 7)}${pad('chain', 10)}wallet`;
  const lines = list.map((w, i) =>
    [
      pad(i + 1, 3),
      pad(w.status === 'excluded' ? `excl:${w.excludedReason ?? ''}`.slice(0, 10) : w.status, 11),
      pad(w.score.toFixed(2), 8),
      pad(w.winnersHit, 6),
      pad(w.tokensTraded ?? '-', 8),
      pad(w.hitRate !== undefined ? `${(w.hitRate * 100).toFixed(1)}%` : '-', 7),
      pad(w.chain, 10),
      w.wallet,
    ].join(''),
  );
  return [head, ...lines];
}

/** `wallets rank`: rebuilds the whole ranking from what is stored. */
export async function walletsRank(ctx: WalletsContext): Promise<number> {
  const { store, print } = ctx;
  const [winners, positions, activity] = await Promise.all([store.listWinners(), store.listWalletPositions(), store.listWalletActivity()]);
  const ranked = rankWallets({
    winners,
    positions,
    activity,
    now: ctx.now ?? new Date(),
    isExcluded: infrastructureReason,
  });
  if (!ctx.dryRun) await store.replaceTrackedWallets(ranked);
  const count = (status: TrackedWallet['status']) => ranked.filter((w) => w.status === status).length;
  print(
    `${ctx.dryRun ? 'dry run: would rank' : 'ranked'} ${ranked.length} wallet(s) with ${MIN_WINNERS_HIT}+ winners: ` +
      `${count('tracked')} tracked, ${count('unverified')} unverified (run \`wallets activity\`), ${count('excluded')} excluded`,
  );
  for (const lead of ranked.filter((w) => w.coTraders?.length)) {
    print(`co-trading: ${shortAddress(lead.wallet, 6, 4)} kept; ${lead.coTraders!.map((w) => shortAddress(w, 6, 4)).join(', ')} merged in (same tokens, same blocks)`);
  }
  for (const line of trackedTable(ranked.slice(0, RANK_PRINT_TOP))) print(line);
  return 0;
}

/** `wallets show [--top N] [--wallet <addr>]`. */
export async function walletsShow(ctx: WalletsContext, flags: WalletsFlags): Promise<number> {
  const { store, print } = ctx;
  let list = await store.listTrackedWallets();
  if (flags.wallet) {
    const wanted = flags.wallet.toLowerCase();
    list = list.filter((w) => w.wallet.toLowerCase() === wanted);
    if (list.length === 0) {
      print(`${flags.wallet} is not in the ranking (it needs ${MIN_WINNERS_HIT}+ winners and a \`wallets rank\`)`);
      return 1;
    }
  } else if (list.length === 0) {
    print('no ranking yet: run `wallets rank`');
    return 0;
  } else {
    list = list.slice(0, flags.top ?? DEFAULT_SHOW_TOP);
  }
  for (const line of trackedTable(list)) print(line);
  // Under the table: which winners each wallet hit, and how early it got in.
  const winners = new Map((await store.listWinners()).map((w) => [w.tokenId, w] as const));
  for (const w of list) {
    const positions = await store.listWalletPositions({ wallet: w.wallet });
    const hits = w.tokens.map((tokenId) => {
      const winner = winners.get(tokenId);
      const early = positions
        .filter((p) => p.tokenId === tokenId && p.minutesAfterLaunch !== undefined)
        .map((p) => p.minutesAfterLaunch as number);
      const minutes = early.length > 0 ? Math.min(...early) : undefined;
      const when = minutes === undefined ? '' : ` +${minutes < 60 ? `${Math.round(minutes)}m` : `${(minutes / 60).toFixed(1)}h`}`;
      return `${winner?.symbol ?? tokenId} (${winner?.chain ?? tokenId.split(':')[0]}${when})`;
    });
    print(`  ${shortAddress(w.wallet, 6, 4)} hit: ${hits.join(', ')}`);
    if (w.coTraders?.length) print(`    one operator with: ${w.coTraders.map((c) => shortAddress(c, 6, 4)).join(', ')}`);
    if (w.coTradesWith) print(`    merged into ${shortAddress(w.coTradesWith, 6, 4)} (co-trading)`);
  }
  return 0;
}

function rpcClientFor(app: AppConfig, chain: Chain, budget: Budget): RpcClient | undefined {
  const table = app.rpc as unknown as Record<string, string[] | undefined>;
  const endpoints = table[chain] ?? [];
  if (endpoints.length === 0) return undefined;
  return new RpcClient({ endpoints, transport: new HttpRpcTransport(), logger: silentLogger, timeoutMs: 15_000, rateLimitMs: 150, attempts: 2, budget });
}

async function realLookupFunders(app: AppConfig, chain: Chain, addresses: readonly string[], notes: string[]) {
  const client = rpcClientFor(app, chain, new Budget(FUNDERS_BUDGET_MS));
  return lookupFirstFunders({
    app,
    chain,
    addresses,
    notes,
    ...(client
      ? {
          txSender: async (hash: string) => {
            const tx = await client.call<{ from?: string } | null>('eth_getTransactionByHash', [hash]);
            return tx?.from ? tx.from.toLowerCase() : undefined;
          },
        }
      : {}),
  });
}

async function realHubFunders(app: AppConfig, chain: Chain, funders: ReadonlyMap<string, string | undefined>): Promise<Set<string>> {
  const budget = new Budget(FUNDERS_BUDGET_MS);
  const client = rpcClientFor(app, chain, budget);
  if (!client) return new Set();
  return (await findHubFunders(client, funders, budget)) ?? new Set();
}

/**
 * `wallets funders [--top N] [--wallet <addr>]`: are the top tracked wallets
 * one operator? Traces who sent each wallet its first native funds, then who
 * funded those funders (two hops), and groups wallets joined by a funder that
 * is not a hub. Read-only: prints, writes nothing. About two Etherscan calls
 * per address per hop. EVM wallets only, traced on the chain they rank on.
 *
 * One funder behind two "independent" crossover wallets means one actor
 * counted twice; that is the 2024 pattern of an operator's wallets being
 * tracked as separate smart money.
 */
export async function walletsFunders(ctx: WalletsContext, flags: WalletsFlags): Promise<number> {
  const { store, print, app } = ctx;
  let list = (await store.listTrackedWallets()).filter((w) => w.status === 'tracked' && isEvm(w.chain));
  if (flags.wallet) {
    const wanted = flags.wallet.split(',').map((a) => a.trim().toLowerCase()).filter(Boolean);
    list = list.filter((w) => wanted.includes(w.wallet.toLowerCase()));
  } else {
    list = list.slice(0, flags.top ?? DEFAULT_FUNDERS_TOP);
  }
  if (list.length === 0) {
    print('no tracked EVM wallets to trace: run `wallets rank`');
    return 0;
  }

  const lookup = ctx.deps.lookupFunders ?? ((chain, addresses, notes) => realLookupFunders(app, chain, addresses, notes));
  const hubsOf = ctx.deps.hubFunders ?? ((chain, funders) => realHubFunders(app, chain, funders));
  const notes: string[] = [];
  const byChain = new Map<Chain, string[]>();
  for (const w of list) byChain.set(w.chain, [...(byChain.get(w.chain) ?? []), w.wallet.toLowerCase()]);

  // edges: address -> its first funder, over both hops, every chain.
  const edges = new Map<string, string | undefined>();
  const hubs = new Set<string>();
  for (const [chain, wallets] of byChain) {
    const hop1 = await lookup(chain, wallets, notes);
    for (const [a, f] of hop1) edges.set(a, f);
    const next = [...new Set([...hop1.values()].filter((f): f is string => !!f && !edges.has(f)))];
    const hop2 = next.length > 0 ? await lookup(chain, next, notes) : new Map<string, string | undefined>();
    for (const [a, f] of hop2) edges.set(a, f);
    for (const h of await hubsOf(chain, edges)) hubs.add(h);
  }

  const parent = new Map<string, string>();
  const find = (a: string): string => {
    let root = a;
    while (parent.get(root) !== undefined && parent.get(root) !== root) root = parent.get(root)!;
    parent.set(a, root);
    return root;
  };
  for (const [a, f] of edges) if (f && f !== a && !hubs.has(f)) parent.set(find(a), find(f));

  const describe = (a: string): string => {
    if (!edges.has(a)) return 'not traced';
    const f = edges.get(a);
    if (!f) return 'no funder found';
    const hop = hubs.has(f) ? `hub ${shortAddress(f, 6, 4)}` : shortAddress(f, 6, 4);
    if (hubs.has(f) || !edges.has(f)) return hop;
    const g = edges.get(f);
    return `${hop} <- ${g ? (hubs.has(g) ? `hub ${shortAddress(g, 6, 4)}` : shortAddress(g, 6, 4)) : 'none'}`;
  };

  print(`funders for ${list.length} tracked wallet(s), two hops; hubs (exchanges, bridges, busy wallets) never link`);
  list.forEach((w, i) => print(`  #${i + 1} ${shortAddress(w.wallet, 6, 4)} (score ${w.score.toFixed(2)}): ${describe(w.wallet.toLowerCase())}`));

  const groups = new Map<string, number[]>();
  list.forEach((w, i) => {
    const root = find(w.wallet.toLowerCase());
    groups.set(root, [...(groups.get(root) ?? []), i + 1]);
  });
  const shared = [...groups].filter(([, members]) => members.length >= 2);
  if (shared.length === 0) {
    print('no shared funder: no two of these wallets trace to one non-hub source');
  } else {
    for (const [root, members] of shared) {
      print(`shared funder ${root}: wallets ${members.map((n) => `#${n}`).join(', ')} read as one operator, not independent picks`);
    }
  }
  if (hubs.size > 0) print(`${hubs.size} hub funder(s) ignored: ${[...hubs].map((h) => shortAddress(h, 6, 4)).join(', ')}`);
  for (const note of [...new Set(notes)]) print(`note: ${note}`);
  return 0;
}
