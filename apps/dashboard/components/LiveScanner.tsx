'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ResearchButton } from '@/components/Admin';
import { ago, clean, pct, safeHref, usd } from '@/lib/clientFormat';
import { chainLabel } from '@/lib/vocab';
import type { LivePayload, LiveRow, LiveStatus } from '@/lib/live';
import type { ScannedRow } from '@/lib/data';

const POLL_MS = 30_000;

/** $25k, $1.5M, $30M: whole-number friendly, unlike usd()'s fixed decimals. */
function compactUsd(v: number): string {
  const fmt = (n: number, unit: string) => `$${Number(n.toFixed(2))}${unit}`;
  if (v >= 1e9) return fmt(v / 1e9, 'B');
  if (v >= 1e6) return fmt(v / 1e6, 'M');
  if (v >= 1e3) return fmt(v / 1e3, 'k');
  return `$${v}`;
}

const STATUS: Record<LiveStatus, { label: string; glyph: string; color: string }> = {
  kept: { label: 'kept', glyph: '✓', color: 'var(--color-good)' },
  'near-miss': { label: 'near-miss', glyph: '≈', color: 'var(--color-warning)' },
  dropped: { label: 'dropped', glyph: '×', color: 'var(--color-ink-muted)' },
  launch: { label: 'launch lane', glyph: '◆', color: 'var(--color-series-1)' },
};

function ChainBadge({ chain }: { chain?: string }) {
  return (
    <span className="num inline-block rounded-[3px] border border-hair px-1 py-[1px] text-[10px] uppercase leading-[14px] text-ink-2">
      {chainLabel(chain)}
    </span>
  );
}

function Delta({ value, text }: { value?: number; text: string }) {
  if (value === undefined || !Number.isFinite(value)) return <span className="num text-ink-muted">{text}</span>;
  const color = value === 0 ? 'var(--color-ink-muted)' : value > 0 ? 'var(--color-good)' : 'var(--color-critical)';
  return (
    <span className="num inline-flex items-center gap-1 whitespace-nowrap" style={{ color }}>
      <span aria-hidden="true">{value === 0 ? '–' : value > 0 ? '▲' : '▼'}</span>
      {text}
    </span>
  );
}

function StatusChip({ row }: { row: LiveRow }) {
  const s = STATUS[row.status];
  return (
    <span
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-[3px] border px-1.5 py-[1px] text-[11px] leading-[16px] text-ink"
      style={{
        borderColor: `color-mix(in srgb, ${s.color} 55%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${s.color} 16%, transparent)`,
      }}
      title={row.reason ?? s.label}
    >
      <span aria-hidden="true" className="num font-semibold">{s.glyph}</span>
      {s.label}
      {row.status === 'kept' && row.wouldScan === false && <span className="text-ink-muted"> · over cap</span>}
    </span>
  );
}

function useVisiblePolling<T>(url: string, intervalMs: number) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const ctl = useRef<AbortController | undefined>(undefined);

  const load = useCallback(async () => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    setLoading(true);
    try {
      const res = await fetch(url, { signal: c.signal, cache: 'no-store' });
      const body = (await res.json()) as T & { error?: string; hint?: string };
      if (!res.ok) throw new Error(body.error ?? `${res.status} ${res.statusText}`);
      setData(body);
      setError(undefined);
    } catch (e) {
      if ((e as { name?: string }).name === 'AbortError') return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (ctl.current === c) setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer === undefined) timer = setInterval(() => void load(), intervalMs);
    };
    const stop = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const onVis = () => {
      if (document.hidden) stop();
      else {
        void load();
        start();
      }
    };
    void load();
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVis);
      ctl.current?.abort();
    };
  }, [load, intervalMs]);

  return { data, error, loading, reload: load };
}

type Filter = 'all' | 'kept' | 'near-miss' | 'dropped' | 'launch' | 'new';

export function LiveScanner() {
  const { data, error, loading, reload } = useVisiblePolling<LivePayload>('/api/live', POLL_MS);
  const [filter, setFilter] = useState<Filter>('all');

  const rows = useMemo(() => {
    const all = data?.rows ?? [];
    const pick =
      filter === 'all' ? all : filter === 'new' ? all.filter((r) => r.reported === false) : all.filter((r) => r.status === filter);
    const weight: Record<LiveStatus, number> = { kept: 0, 'near-miss': 1, launch: 2, dropped: 3 };
    return [...pick].sort(
      (a, b) =>
        weight[a.status] - weight[b.status] ||
        (a.triageRank ?? 1e9) - (b.triageRank ?? 1e9) ||
        a.bestRank - b.bestRank,
    );
  }, [data, filter]);

  const tabs: { key: Filter; label: string; n?: number }[] = [
    { key: 'all', label: 'All', n: data?.rows.length },
    { key: 'kept', label: 'Kept', n: data?.counts.kept },
    { key: 'near-miss', label: 'Near-miss', n: data?.counts.nearMiss },
    { key: 'dropped', label: 'Dropped', n: data?.counts.dropped },
    { key: 'launch', label: 'Launches', n: data?.counts.launches },
    { key: 'new', label: 'New to DB', n: data?.rows.filter((r) => r.reported === false).length },
  ];

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-hair px-3 py-2">
        <div role="tablist" className="flex flex-wrap gap-1">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={filter === t.key}
              onClick={() => setFilter(t.key)}
              className={`rounded-[3px] px-2 py-1 text-[12px] ${filter === t.key ? 'bg-raise text-ink' : 'text-ink-muted hover:bg-raise hover:text-ink-2'}`}
            >
              {t.label}
              {t.n !== undefined && <span className="num ml-1 text-ink-muted">{t.n}</span>}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2 text-[11px] text-ink-muted" aria-live="polite">
          {loading ? 'refreshing…' : data ? `snapshot ${data.ageSeconds}s old${data.cached ? ' (cached)' : ''}` : ''}
          <button type="button" onClick={() => void reload()} className="rounded-[3px] border border-hair bg-raise px-2 py-1 text-ink-2 hover:text-ink">
            Refresh
          </button>
        </div>
      </div>

      {data?.effective && (
        <p className="num border-b border-hair px-3 py-1.5 text-[11px] text-ink-muted">
          chains: {data.effective.chains.length ? data.effective.chains.join(', ') : 'all'} · min liq{' '}
          {compactUsd(data.effective.minLiquidityUsd)} · mcap cap {compactUsd(data.effective.maxMarketCapUsd)}
        </p>
      )}
      {error && (
        <p role="alert" className="border-b border-hair px-3 py-2 text-[12px] text-critical">
          {error}
        </p>
      )}
      {data && data.errors.length > 0 && (
        <p className="border-b border-hair px-3 py-2 text-[11px] text-warning">
          Source errors: {data.errors.map((e) => `${clean(e.source, 40)}: ${clean(e.error, 120)}`).join(' · ')}
        </p>
      )}
      {data && !data.nearMissSupported && (
        <p className="px-3 pt-2 text-[11px] text-ink-muted">
          Near-miss data is not provided by this build of the filter; near-miss tokens appear under Dropped.
        </p>
      )}
      {data && !data.dbAvailable && (
        <p className="px-3 pt-2 text-[11px] text-ink-muted">Database unreachable: new/seen markers are unavailable.</p>
      )}

      <div className="overflow-x-auto px-3 py-3">
        <table className="w-full min-w-[980px] border-collapse text-[12px]">
          <thead>
            <tr className="border-b border-axis text-left text-[10px] uppercase tracking-[0.1em] text-ink-muted">
              <th scope="col" className="py-1.5 pr-3">Token</th>
              <th scope="col" className="py-1.5 pr-3">Filter</th>
              <th scope="col" className="py-1.5 pr-3">DB</th>
              <th scope="col" className="py-1.5 pr-3 text-right">Liquidity</th>
              <th scope="col" className="py-1.5 pr-3 text-right">Vol 24h</th>
              <th scope="col" className="py-1.5 pr-3 text-right">Mkt cap</th>
              <th scope="col" className="py-1.5 pr-3 text-right">Age</th>
              <th scope="col" className="py-1.5 pr-3 text-right">24h</th>
              <th scope="col" className="py-1.5 pr-3 text-right">Rank</th>
              <th scope="col" className="py-1.5 pr-3">Sources</th>
              <th scope="col" className="py-1.5">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const pair = safeHref(r.pairUrl) ?? `https://dexscreener.com/${encodeURIComponent(r.chain)}/${encodeURIComponent(r.address)}`;
              return (
                <tr key={`${r.lane}:${r.tokenId}`} className="border-b border-grid align-top hover:bg-raise">
                  <th scope="row" className="py-2 pr-3 text-left font-normal">
                    <div className="flex items-baseline gap-2">
                      <span className="num text-[13px] font-semibold text-ink">{clean(r.symbol)}</span>
                      <span className="max-w-[16ch] truncate text-[11px] text-ink-muted">{clean(r.name)}</span>
                    </div>
                    <ChainBadge chain={r.chain} />
                  </th>
                  <td className="py-2 pr-3">
                    <StatusChip row={r} />
                    {r.reason && <div className="mt-0.5 max-w-[28ch] text-[11px] text-ink-muted">{clean(r.reason, 120)}</div>}
                  </td>
                  <td className="py-2 pr-3 text-[11px]">
                    {r.reported === undefined ? (
                      <span className="text-ink-muted">—</span>
                    ) : r.reported ? (
                      <Link href={`/token/${encodeURIComponent(r.tokenId)}`} className="text-ink-2 underline">report</Link>
                    ) : (
                      <span className="font-semibold text-ink">new</span>
                    )}
                  </td>
                  <td className="num py-2 pr-3 text-right">{usd(r.liquidityUsd)}</td>
                  <td className="num py-2 pr-3 text-right">{usd(r.volume24hUsd)}</td>
                  <td className="num py-2 pr-3 text-right">{usd(r.marketCapUsd)}</td>
                  <td className="num py-2 pr-3 text-right">{r.ageHours === undefined ? '—' : r.ageHours < 48 ? `${Math.round(r.ageHours)}h` : `${Math.round(r.ageHours / 24)}d`}</td>
                  <td className="num py-2 pr-3 text-right"><Delta value={r.priceChange24h} text={pct(r.priceChange24h)} /></td>
                  <td className="num py-2 pr-3 text-right">
                    #{r.bestRank}
                    {r.triageRank !== undefined && <div className="text-[10px] text-ink-muted">triage {r.triageRank}</div>}
                  </td>
                  <td className="py-2 pr-3 text-[11px] text-ink-2">
                    {r.sources.map((s) => clean(s, 20)).join(', ')}
                  </td>
                  <td className="py-2">
                    <div className="flex flex-col items-start gap-1">
                      <a href={pair} target="_blank" rel="noopener noreferrer" className="text-[11px] text-ink-2 underline">pair</a>
                      <ResearchButton tokenId={r.tokenId} compact />
                    </div>
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={11} className="py-6 text-center text-[12px] text-ink-muted">
                  {loading ? 'Scanning sources…' : 'Nothing in this view.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function LatestScanned() {
  const { data, error } = useVisiblePolling<{ rows: ScannedRow[] }>('/api/scanned', POLL_MS);
  const rows = data?.rows ?? [];
  return (
    <div className="px-3 py-3">
      {error && <p role="alert" className="mb-2 text-[12px] text-critical">{error}</p>}
      {rows.length === 0 && !error ? (
        <p className="text-[12px] text-ink-muted">No scanned tokens yet.</p>
      ) : (
        <ul className="grid gap-x-6 sm:grid-cols-2">
          {rows.map((r) => (
            <li key={r.tokenId} className="flex items-baseline gap-2 border-b border-grid py-1.5 text-[12px]">
              <Link href={`/token/${encodeURIComponent(r.tokenId)}`} className="num font-semibold text-ink hover:underline">
                {clean(r.symbol)}
              </Link>
              <ChainBadge chain={r.chain} />
              {r.tier && <span className="num text-[11px] text-ink-2">{r.tier}{r.score !== undefined ? ` ${Math.round(r.score)}` : ''}</span>}
              <span className="num ml-auto text-[11px] text-ink-muted">{usd(r.liquidityUsd)} liq</span>
              <span className="text-[11px] text-ink-muted">{ago(r.capturedAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
