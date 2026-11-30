/**
 * Wallet crossover: wallets that were early to several established memecoin
 * winners, ranked so that luck and spray-and-pray do not read as skill.
 *
 * The raw claim ("this wallet bought four winners early") is nearly worthless
 * on its own. A wallet that buys 500 launches a month will have bought most
 * winners by accident, and only the winners are ever listed, so the list is
 * survivorship-biased by construction. Everything below exists to put the
 * denominator back: how many tokens did the wallet buy in total, and how many
 * of those were winners?
 *
 * Evidence only. Nothing here feeds `scoring.ts` or an alert rule; the match
 * is stored on the chain analysis and shown in the brief. Weights stay out of
 * the score until outcomes show that tracked-wallet entries survive more.
 *
 * Pure: reading history from explorers and storing results live elsewhere
 * (`packages/chain/src/history.ts`, `apps/worker/src/wallets.ts`).
 */
import { isEvm, type Chain } from './chains';

/** A token that already made it: the ground truth wallets are scored against. */
export interface WinnerToken {
  /** `tokenId(chain, address)`, the same id every other table uses. */
  tokenId: string;
  chain: Chain;
  address: string;
  symbol: string;
  /** First trade, filled in by the backfill from the first buy it reads. */
  launchedAt?: string;
  addedAt: string;
  note?: string;
}

export type PositionRole = 'early-buyer' | 'top-holder';

/** One wallet's position in one winner. */
export interface WalletPosition {
  wallet: string;
  chain: Chain;
  tokenId: string;
  role: PositionRole;
  firstBuyAt?: string;
  minutesAfterLaunch?: number;
  /** 1 = first buyer / largest holder. */
  rank: number;
}

/**
 * How many distinct tokens a wallet bought in the lookback: the denominator
 * of its hit rate. `truncated` means the page cap was hit and the count is a
 * floor, which makes the hit rate optimistic (never pessimistic).
 */
export interface WalletActivity {
  wallet: string;
  chain: Chain;
  tokensTraded: number;
  windowDays: number;
  measuredAt: string;
  truncated: boolean;
  /**
   * Token contract -> block of the wallet's first buy, from the same read.
   * EVM only. Two wallets that first-buy the same tokens in the same blocks
   * are one operator (`coTradingClusters`).
   */
  firstBuys?: Record<string, number>;
}

export type TrackedStatus = 'tracked' | 'unverified' | 'excluded';

export interface TrackedWallet {
  wallet: string;
  chain: Chain;
  /** 0 unless `tracked`. Higher is better; only comparable within one ranking. */
  score: number;
  winnersHit: number;
  tokensTraded?: number;
  hitRate?: number;
  /** Ids of the winners this wallet was in. */
  tokens: string[];
  status: TrackedStatus;
  excludedReason?: string;
  /** On a cluster's lead: the other wallets merged into it as one operator. */
  coTraders?: string[];
  /** On a merged member (`excluded`, reason `co-trading`): the lead it was merged into. */
  coTradesWith?: string;
  updatedAt: string;
}

/** What a live token's early buyers and top holders matched against the tracked list. */
export interface SmartMoneyHit {
  /** Distinct candidate wallets compared against the list. */
  checked: number;
  matched: { wallet: string; role: PositionRole; score: number; winnersHit: number; tokens: string[] }[];
  /** A funder two or more matched wallets share: the cabal reading. */
  sharedFunder?: string;
  note?: string;
}

/** Fewer winners than this is a coincidence, not a pattern. */
export const MIN_WINNERS_HIT = 2;

/**
 * Distinct tokens bought in the lookback above which a wallet is a spray bot
 * (or a router, aggregator or sniper farm), not a picker. Such a wallet hits
 * winners by volume. Excluded outright rather than merely down-weighted: its
 * hit rate is near zero but a long list of winners could still outrank a
 * careful wallet on raw earliness.
 */
export const MAX_TOKENS_TRADED = 1500;

/**
 * Pseudo-count added to the denominator of the hit rate, so 2 of 2 is not
 * "100%". With the prior at 10 a wallet that bought 2 tokens and hit both has
 * a hit rate of 2/12, and it takes real volume of real hits to approach 1.
 */
export const HIT_RATE_PRIOR = 10;

/** Half-life of a winner's weight, in days: how fast "fresh" turns "established". */
export const RECENCY_HALF_LIFE_DAYS = 180;

/**
 * Extra weight a brand-new winner carries over an established one. The weight
 * of a winner is `1 + RECENCY_BOOST * 0.5 ** (ageDays / RECENCY_HALF_LIFE_DAYS)`:
 * established winners count 1, fresh ones up to 2. Recent winners say more
 * about whether a wallet is still sharp.
 */
export const RECENCY_BOOST = 1;

/** Scales `raw * hitRate` so typical scores land around 0.1 to 5. */
export const SCORE_SCALE = 10;

/**
 * Co-trading: two wallets are one operator when at least this many tokens
 * were first bought by both in the same block...
 */
export const CO_TRADE_MIN_SAME_BLOCK = 5;
/**
 * ...and those same-block buys cover at least this share of the smaller
 * wallet's tokens. Independent snipers share the odd launch block; a
 * multi-wallet bot shares nearly all of them.
 */
export const CO_TRADE_MIN_SHARE = 0.5;

/** Earliness credited to a position with no timing (a holder read at one instant). */
export const UNTIMED_EARLINESS = 0.5;

const DAY_MS = 86_400_000;

/**
 * The one key for a wallet, used by the ranker, the matcher and the store
 * alike. One EVM address is one owner on every EVM chain, so EVM wallets share
 * an `evm:` key: a wallet early on a winner on Ethereum and another on Base is
 * one crossover, and a tracked wallet matches whatever chain a token is on.
 * EVM addresses are case-insensitive (EIP-55 is only a checksum); Solana
 * addresses are base58 and case-sensitive.
 */
export function walletKey(chain: Chain, wallet: string): string {
  return isEvm(chain) ? `evm:${wallet.toLowerCase()}` : `${chain}:${wallet}`;
}

/**
 * The chain a cross-chain EVM group is read on: Ethereum when it has a
 * position there (its activity is measurable through Etherscan), else the
 * chain it was first seen on.
 */
export function preferredChain(current: Chain, next: Chain): Chain {
  return current === 'ethereum' || next !== 'ethereum' ? current : next;
}

/** Weight of one winner: fresh winners count up to `1 + RECENCY_BOOST`, old ones 1. */
export function winnerWeight(winner: Pick<WinnerToken, 'launchedAt'>, now: Date): number {
  const launched = winner.launchedAt ? Date.parse(winner.launchedAt) : Number.NaN;
  if (!Number.isFinite(launched)) return 1;
  const ageDays = Math.max(0, (now.getTime() - launched) / DAY_MS);
  return 1 + RECENCY_BOOST * 0.5 ** (ageDays / RECENCY_HALF_LIFE_DAYS);
}

/**
 * Entries inside this many minutes of launch all earn the same earliness.
 * Launch-block and first-minutes buys are what sniper bots and insiders do;
 * being faster than a person could read the token says speed, not judgment.
 * So the credit stops rising at 15 minutes (0.8) instead of reaching 1 at
 * block zero, and a sniper no longer outranks a picker on timing alone.
 */
export const EARLINESS_CAP_MINUTES = 15;

/** 0.8 for the first 15 minutes, 0.5 an hour in, falling toward 0. Untimed positions get `UNTIMED_EARLINESS`. */
export function earliness(position: Pick<WalletPosition, 'minutesAfterLaunch'>): number {
  const minutes = position.minutesAfterLaunch;
  if (minutes === undefined || !Number.isFinite(minutes)) return UNTIMED_EARLINESS;
  return 1 / (1 + Math.max(EARLINESS_CAP_MINUTES, minutes) / 60);
}

export interface RankInput {
  winners: readonly WinnerToken[];
  positions: readonly WalletPosition[];
  activity: readonly WalletActivity[];
  now: Date;
  /**
   * Returns a reason (or true) for wallets that are infrastructure, not people:
   * exchanges, routers, pools, bonding curves, burn addresses.
   */
  isExcluded?: (wallet: string, chain: Chain) => string | boolean | undefined;
}

/**
 * Ranks wallets by how early they were to the winners, corrected for how many
 * tokens they bought in total.
 *
 * - `winnersHit` counts distinct winners; positions in tokens that are not on
 *   the winners list are ignored.
 * - `raw` is the sum over those winners of weight x the wallet's best
 *   earliness on that token (a wallet that was both an early buyer and a top
 *   holder counts once, at its better position).
 * - `hitRate = winnersHit / (tokensTraded + HIT_RATE_PRIOR)`, and
 *   `score = raw * hitRate * SCORE_SCALE`. `tokensTraded` is floored at
 *   `winnersHit` so a mismatched lookback cannot push the rate above 1.
 * - No activity row: `unverified`, score 0. Without a denominator there is no
 *   rank, and such a wallet is never matched against a live token.
 * - `tokensTraded > MAX_TOKENS_TRADED`: excluded as `spray`.
 * - Tracked wallets whose first buys line up block for block are one
 *   operator: the best-scoring stays tracked (`coTraders`), the rest are
 *   excluded as `co-trading` (`coTradesWith`).
 *
 * Only wallets with at least `MIN_WINNERS_HIT` winners are returned.
 */
export function rankWallets(input: RankInput): TrackedWallet[] {
  const winners = new Map(input.winners.map((w) => [w.tokenId, w] as const));
  const activity = new Map(input.activity.map((a) => [walletKey(a.chain, a.wallet), a] as const));
  const updatedAt = input.now.toISOString();

  interface Group {
    wallet: string;
    chain: Chain;
    best: Map<string, number>;
  }
  const groups = new Map<string, Group>();
  for (const position of input.positions) {
    if (!winners.has(position.tokenId)) continue;
    const key = walletKey(position.chain, position.wallet);
    const group = groups.get(key) ?? { wallet: position.wallet, chain: position.chain, best: new Map() };
    group.chain = preferredChain(group.chain, position.chain);
    group.best.set(position.tokenId, Math.max(group.best.get(position.tokenId) ?? 0, earliness(position)));
    groups.set(key, group);
  }

  const out: TrackedWallet[] = [];
  for (const [key, group] of groups) {
    const winnersHit = group.best.size;
    if (winnersHit < MIN_WINNERS_HIT) continue;
    const tokens = [...group.best.keys()].sort();
    const base = { wallet: group.wallet, chain: group.chain, winnersHit, tokens, updatedAt };
    const seen = activity.get(key);
    const tokensTraded = seen?.tokensTraded;

    const excluded = input.isExcluded?.(group.wallet, group.chain);
    if (excluded) {
      out.push({
        ...base,
        score: 0,
        status: 'excluded',
        excludedReason: typeof excluded === 'string' ? excluded : 'excluded',
        ...(tokensTraded !== undefined ? { tokensTraded } : {}),
      });
      continue;
    }
    if (!seen) {
      out.push({ ...base, score: 0, status: 'unverified' });
      continue;
    }
    if (seen.tokensTraded > MAX_TOKENS_TRADED) {
      out.push({ ...base, score: 0, status: 'excluded', excludedReason: 'spray', tokensTraded: seen.tokensTraded });
      continue;
    }

    let raw = 0;
    for (const [tokenId, best] of group.best) raw += winnerWeight(winners.get(tokenId)!, input.now) * best;
    const hitRate = winnersHit / (Math.max(seen.tokensTraded, winnersHit) + HIT_RATE_PRIOR);
    out.push({ ...base, score: raw * hitRate * SCORE_SCALE, status: 'tracked', tokensTraded: seen.tokensTraded, hitRate });
  }

  out.sort(
    (a, b) => b.score - a.score || b.winnersHit - a.winnersHit || (walletKey(a.chain, a.wallet) < walletKey(b.chain, b.wallet) ? -1 : 1),
  );

  // One operator's wallets count once: the best-scoring member stays tracked,
  // the rest are excluded and point at it. `out` is sorted, so the first member
  // met is the lead.
  const tracked = out.filter((w) => w.status === 'tracked');
  const clusters = coTradingClusters(
    tracked.map((w) => ({ key: walletKey(w.chain, w.wallet), firstBuys: activity.get(walletKey(w.chain, w.wallet))?.firstBuys })),
  );
  const leadOf = new Map<string, TrackedWallet>();
  for (const w of tracked) {
    const root = clusters.get(walletKey(w.chain, w.wallet));
    if (root === undefined) continue;
    const lead = leadOf.get(root);
    if (!lead) {
      leadOf.set(root, w);
      continue;
    }
    lead.coTraders = [...(lead.coTraders ?? []), w.wallet];
    w.status = 'excluded';
    w.excludedReason = 'co-trading';
    w.coTradesWith = lead.wallet;
    w.score = 0;
  }
  return out.sort(
    (a, b) => b.score - a.score || b.winnersHit - a.winnersHit || (walletKey(a.chain, a.wallet) < walletKey(b.chain, b.wallet) ? -1 : 1),
  );
}

/** Same-block first buys two fingerprints share. */
export function sameBlockBuys(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): number {
  let n = 0;
  for (const [token, block] of Object.entries(a)) if (b[token] === block) n += 1;
  return n;
}

/**
 * Groups wallets whose first buys line up block for block (see
 * `CO_TRADE_MIN_SAME_BLOCK`, `CO_TRADE_MIN_SHARE`). Returns wallet key ->
 * cluster id for wallets in a cluster of two or more; others are absent.
 * Wallets without a fingerprint never link. Linking is transitive.
 */
export function coTradingClusters(wallets: readonly { key: string; firstBuys?: Readonly<Record<string, number>> }[]): Map<string, string> {
  const withPrints = wallets.filter((w) => w.firstBuys && Object.keys(w.firstBuys).length >= CO_TRADE_MIN_SAME_BLOCK);
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let root = k;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    parent.set(k, root);
    return root;
  };
  for (let i = 0; i < withPrints.length; i++) {
    for (let j = i + 1; j < withPrints.length; j++) {
      const a = withPrints[i]!;
      const b = withPrints[j]!;
      const shared = sameBlockBuys(a.firstBuys!, b.firstBuys!);
      const smaller = Math.min(Object.keys(a.firstBuys!).length, Object.keys(b.firstBuys!).length);
      if (shared >= CO_TRADE_MIN_SAME_BLOCK && shared / smaller >= CO_TRADE_MIN_SHARE) parent.set(find(a.key), find(b.key));
    }
  }
  const size = new Map<string, number>();
  for (const w of withPrints) size.set(find(w.key), (size.get(find(w.key)) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const w of withPrints) if ((size.get(find(w.key)) ?? 0) >= 2) out.set(w.key, find(w.key));
  return out;
}

export interface MatchInput {
  chain: Chain;
  candidates: readonly { wallet: string; role: PositionRole }[];
  /** Keyed by `walletKey`. Only `tracked` entries can match. */
  tracked: ReadonlyMap<string, TrackedWallet>;
  /** wallet -> the address that funded it, from the funding trace. Keys are matched through `walletKey`. */
  funders?: ReadonlyMap<string, string>;
}

const SHARED_FUNDER_NOTE = 'matched wallets share a funder: reads as an insider cluster, not independent smart money';

/**
 * Which of a live token's early buyers and top holders are on the tracked list.
 *
 * Candidates are deduped by wallet, keeping the early-buyer role when a wallet
 * is both. Two matched wallets with one funder are one actor, not two
 * independent picks: that is how a cabal that keeps launching winners would
 * otherwise look like alpha, so it is flagged instead of counted as agreement.
 *
 * Undefined when there was nothing to check.
 */
export function matchSmartMoney(input: MatchInput): SmartMoneyHit | undefined {
  const byKey = new Map<string, { wallet: string; role: PositionRole }>();
  for (const candidate of input.candidates) {
    const key = walletKey(input.chain, candidate.wallet);
    const existing = byKey.get(key);
    if (!existing || (existing.role !== 'early-buyer' && candidate.role === 'early-buyer')) byKey.set(key, candidate);
  }
  if (byKey.size === 0) return undefined;

  const matched: SmartMoneyHit['matched'] = [];
  const funderOf = new Map<string, string>();
  for (const [key, candidate] of byKey) {
    const tracked = input.tracked.get(key);
    if (!tracked || tracked.status !== 'tracked') continue;
    matched.push({
      wallet: candidate.wallet,
      role: candidate.role,
      score: tracked.score,
      winnersHit: tracked.winnersHit,
      tokens: tracked.tokens,
    });
    const funder = input.funders?.get(key) ?? input.funders?.get(candidate.wallet) ?? input.funders?.get(candidate.wallet.toLowerCase());
    if (funder) funderOf.set(key, isEvm(input.chain) ? funder.toLowerCase() : funder);
  }
  matched.sort((a, b) => b.score - a.score || (a.wallet < b.wallet ? -1 : 1));

  const hit: SmartMoneyHit = { checked: byKey.size, matched };
  const counts = new Map<string, number>();
  for (const funder of funderOf.values()) counts.set(funder, (counts.get(funder) ?? 0) + 1);
  const shared = [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
  if (shared) {
    hit.sharedFunder = shared[0];
    hit.note = SHARED_FUNDER_NOTE;
  }
  return hit;
}
