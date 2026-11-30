/**
 * The pipeline's side of the wallet crossover (docs/wallets.md): compare a
 * token's early buyers and top holders with the tracked-wallet list and put
 * the result on its chain analysis.
 *
 * Evidence only. Nothing here touches the score, a tier or an alert rule, and
 * nothing here may fail a run: a list that cannot be read is a warning and an
 * empty match set, a match that throws is dropped.
 */
import {
  type ChainAnalysis,
  type Logger,
  type ProvenanceStore,
  type TrackedWallet,
  matchSmartMoney,
  shortAddress,
  walletKey,
} from '@provenance/core';

export type TrackedIndex = ReadonlyMap<string, TrackedWallet>;

/** The tracked wallets, once per run. Empty (and silent) when there are none or the read fails. */
export async function loadTrackedIndex(store: ProvenanceStore, log: Logger): Promise<TrackedIndex> {
  try {
    const list = await store.listTrackedWallets({ status: 'tracked' });
    return new Map(list.map((w) => [walletKey(w.chain, w.wallet), w] as const));
  } catch (error) {
    // A database that has not been migrated to the wallets tables yet lands here too.
    log.warn('tracked wallets not loaded; smart-money match skipped', { error: error instanceof Error ? error.message : String(error) });
    return new Map();
  }
}

/**
 * Sets `analysis.smartMoney` and adds one note when a tracked wallet is among
 * the early buyers or the (non-pool) top holders. A no-op for an empty list.
 * Early buyers exist on EVM only; on Solana the match runs on top holders.
 */
export function applySmartMoney(analysis: ChainAnalysis, tracked: TrackedIndex, log?: Logger): void {
  if (tracked.size === 0) return;
  try {
    const candidates = [
      ...(analysis.earlyBuyers ?? []).map((b) => ({ wallet: b.address, role: 'early-buyer' as const })),
      ...analysis.topHolders
        .filter((h) => !h.excludedFromConcentration)
        .map((h) => ({ wallet: h.address, role: 'top-holder' as const })),
    ];
    const funders = new Map<string, string>();
    for (const cluster of analysis.funding?.clusters ?? []) {
      for (const member of cluster.members ?? []) funders.set(walletKey(analysis.chain, member), cluster.funder);
    }
    const hit = matchSmartMoney({ chain: analysis.chain, candidates, tracked, funders });
    if (!hit) return;
    analysis.smartMoney = hit;
    const best = hit.matched[0];
    if (!best) return;
    analysis.notes.push(
      `Tracked wallets: ${hit.matched.length} of ${hit.checked} early buyer(s)/top holder(s) on the list ` +
        `(top: ${shortAddress(best.wallet, 6, 4)} hit ${best.winnersHit} winners as ${best.role})` +
        `${hit.sharedFunder ? `; ${hit.note}` : ''}.`,
    );
  } catch (error) {
    log?.warn('smart-money match failed', { tokenId: analysis.tokenId, error: error instanceof Error ? error.message : String(error) });
  }
}
