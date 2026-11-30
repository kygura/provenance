'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

/**
 * Owner controls. The admin token lives only in this browser's localStorage and is
 * sent as `x-admin-token` to our own API routes; those hold the GitHub token.
 * Controls render only once a token has been entered, but the server is the gate.
 */

const KEY = 'provenance.adminToken';
const listeners = new Set<() => void>();

function readToken(): string {
  try {
    return window.localStorage.getItem(KEY) ?? '';
  } catch {
    return '';
  }
}

function writeToken(value: string): void {
  try {
    if (value) window.localStorage.setItem(KEY, value);
    else window.localStorage.removeItem(KEY);
  } catch {
    // Storage blocked: the token simply will not persist.
  }
  listeners.forEach((l) => l());
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  window.addEventListener('storage', cb);
  return () => {
    listeners.delete(cb);
    window.removeEventListener('storage', cb);
  };
}

export function useAdminToken(): string {
  return useSyncExternalStore(subscribe, readToken, () => '');
}

interface DispatchResult {
  ok: boolean;
  message: string;
  actionsUrl?: string;
}

async function post(path: string, token: string, body?: unknown): Promise<DispatchResult> {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'x-admin-token': token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; actionsUrl?: string };
    if (res.ok) return { ok: true, message: 'Dispatched.', actionsUrl: data.actionsUrl };
    return {
      ok: false,
      message: data.error ?? `${res.status} ${res.statusText}`,
      actionsUrl: data.actionsUrl,
    };
  } catch {
    return { ok: false, message: 'Network error.' };
  }
}

const btn =
  'rounded-[3px] border border-hair bg-raise px-2 py-1 text-[11px] text-ink-2 hover:text-ink disabled:opacity-50';

export function UnlockBox() {
  const token = useAdminToken();
  const [draft, setDraft] = useState('');
  if (token) {
    return (
      <button type="button" className={btn} onClick={() => writeToken('')} title="Forget the admin token in this browser">
        Lock controls
      </button>
    );
  }
  return (
    <form
      className="flex items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (draft.trim()) writeToken(draft.trim());
        setDraft('');
      }}
    >
      <input
        type="password"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="admin token"
        autoComplete="off"
        aria-label="Admin token"
        className="num w-28 rounded-[3px] border border-hair bg-plane px-1.5 py-1 text-[11px] text-ink placeholder:text-ink-muted"
      />
      <button type="submit" className={btn}>Unlock</button>
    </form>
  );
}

function useDispatch(path: string, body?: unknown) {
  const token = useAdminToken();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DispatchResult | undefined>();
  const run = useCallback(async () => {
    setBusy(true);
    setResult(undefined);
    setResult(await post(path, token, body));
    setBusy(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, token, JSON.stringify(body)]);
  return { token, busy, result, run };
}

function Outcome({ result }: { result?: DispatchResult }) {
  if (!result) return null;
  return (
    <span role="status" className={`text-[11px] ${result.ok ? 'text-ink-2' : 'text-critical'}`}>
      {result.message}
      {result.actionsUrl && (
        <>
          {' '}
          <a href={result.actionsUrl} target="_blank" rel="noopener noreferrer" className="underline">
            View runs
          </a>
        </>
      )}
    </span>
  );
}

export function ScanButton() {
  const { token, busy, result, run } = useDispatch('/api/actions/scan');
  if (!token) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <button type="button" className={btn} disabled={busy} onClick={run} title="Dispatch a full provenance run now (skips the cadence gate)">
        {busy ? 'Dispatching…' : 'Scan now'}
      </button>
      <Outcome result={result} />
    </span>
  );
}

export function ResearchButton({ tokenId, compact = false }: { tokenId: string; compact?: boolean }) {
  const { token, busy, result, run } = useDispatch('/api/actions/research', { tokenId });
  if (!token) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <button type="button" className={btn} disabled={busy} onClick={run} title={`Dispatch research for ${tokenId}`}>
        {busy ? '…' : compact ? 'Research' : 'Research this token'}
      </button>
      {!compact || result ? <Outcome result={result} /> : null}
    </span>
  );
}

type SettingName =
  | 'CADENCE_MODE'
  | 'RESEARCH_MODE'
  | 'MIN_LIQUIDITY_USD'
  | 'MAX_MARKET_CAP_USD'
  | 'PROVENANCE_CHAINS';

/**
 * Scannable chains, matching CHAINS in packages/core/src/chains.ts without `unknown`. Kept local
 * because core's index pulls node:crypto and cannot be bundled for the browser; the server
 * validates every saved value against core.
 */
const CHAIN_OPTIONS = [
  'solana',
  'ethereum',
  'base',
  'bsc',
  'arbitrum',
  'polygon',
  'avalanche',
  'sui',
  'ton',
  'blast',
  'hyperliquid',
] as const;

const NUMBER_FIELDS: {
  name: 'MIN_LIQUIDITY_USD' | 'MAX_MARKET_CAP_USD';
  label: string;
  min: number;
  max: number;
  hint: string;
}[] = [
  {
    name: 'MIN_LIQUIDITY_USD',
    label: 'Min liquidity',
    min: 1_000,
    max: 10_000_000,
    hint: 'Pools below this liquidity are dropped from the trending filter (default $25,000).',
  },
  {
    name: 'MAX_MARKET_CAP_USD',
    label: 'Mcap ceiling',
    min: 100_000,
    max: 10_000_000_000,
    hint: 'Soft ceiling on the larger of market cap and FDV (default $30,000,000). Tokens above it are deprioritised behind every smaller token; above 2x they are dropped. Fuzzy tolerance extends the cutoff for near-misses.',
  },
];

function fmtUsd(raw: string | number): string {
  const n = Number(raw);
  return Number.isFinite(n) ? `$${n.toLocaleString('en-US')}` : String(raw);
}

function chainsOf(value: string | undefined | null): string[] {
  return value ? value.split(',').filter(Boolean) : [];
}

interface SettingState {
  value: string | null;
  effective: string;
}

const SETTING_FIELDS: {
  name: SettingName;
  label: string;
  options: { value: string; hint: string }[];
}[] = [
  {
    name: 'CADENCE_MODE',
    label: 'Cadence',
    options: [
      { value: 'peak', hint: 'Full run every hour (default).' },
      { value: 'elevated', hint: 'Full run every 2 hours.' },
      { value: 'base', hint: 'Full run every 4 hours.' },
      { value: 'auto', hint: 'Adaptive: follows market activity between base, elevated and peak.' },
    ],
  },
  {
    name: 'RESEARCH_MODE',
    label: 'Research',
    options: [
      { value: 'api-then-routine', hint: 'LLM API first, hand the rest to the routine (default).' },
      { value: 'api', hint: 'LLM API only.' },
      { value: 'routine', hint: 'Routine only; never use the API.' },
      { value: 'routine-then-api', hint: 'Routine first, API as fallback.' },
    ],
  },
];

async function settingsRequest(
  token: string,
  init?: { name: SettingName; value: string },
): Promise<{ ok: boolean; message: string; settings?: Record<string, SettingState> }> {
  try {
    const res = await fetch('/api/actions/settings', {
      method: init ? 'POST' : 'GET',
      headers: { 'x-admin-token': token, 'content-type': 'application/json' },
      body: init ? JSON.stringify(init) : undefined,
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      settings?: Record<string, SettingState>;
    };
    if (res.ok) return { ok: true, message: '', settings: data.settings };
    return { ok: false, message: data.error ?? `${res.status} ${res.statusText}` };
  } catch {
    return { ok: false, message: 'Network error.' };
  }
}

function SettingRow({
  field,
  state,
  token,
  onSaved,
}: {
  field: (typeof SETTING_FIELDS)[number];
  state?: SettingState;
  token: string;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | undefined>();
  const selected = draft ?? state?.effective ?? field.options[0]?.value ?? '';
  const hint = field.options.find((o) => o.value === selected)?.hint ?? '';
  const dirty = state !== undefined && selected !== state.effective;

  const save = async () => {
    setBusy(true);
    setNote(undefined);
    const r = await settingsRequest(token, { name: field.name, value: selected });
    setBusy(false);
    if (r.ok) {
      setNote({ ok: true, text: 'Saved. Applies from the next run.' });
      setDraft(undefined);
      onSaved();
    } else {
      setNote({ ok: false, text: r.message });
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={field.name} className="w-16 text-[11px] text-ink-muted">
          {field.label}
        </label>
        <select
          id={field.name}
          value={selected}
          disabled={busy || !state}
          onChange={(e) => {
            setDraft(e.target.value);
            setNote(undefined);
          }}
          className="num rounded-[3px] border border-hair bg-plane px-1.5 py-1 text-[11px] text-ink"
        >
          {field.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.value}
            </option>
          ))}
        </select>
        <button type="button" className={btn} disabled={busy || !dirty} onClick={save}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <span className="text-[11px] text-ink-muted">
          current: <span className="num text-ink-2">{state ? (state.value ?? `unset (${state.effective})`) : '…'}</span>
        </span>
        {note && (
          <span role="status" className={`text-[11px] ${note.ok ? 'text-ink-2' : 'text-critical'}`}>
            {note.text}
          </span>
        )}
      </div>
      <p className="pl-[72px] text-[11px] text-ink-muted">{hint}</p>
    </div>
  );
}

/** Shared Save handling for the non-enum rows. */
function useSave(name: SettingName, token: string, onSaved: () => void) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | undefined>();
  const save = async (value: string, done: () => void) => {
    setBusy(true);
    setNote(undefined);
    const r = await settingsRequest(token, { name, value });
    setBusy(false);
    if (r.ok) {
      setNote({ ok: true, text: 'Saved. Applies from the next run.' });
      done();
      onSaved();
    } else {
      setNote({ ok: false, text: r.message });
    }
  };
  return { busy, note, save, clearNote: () => setNote(undefined) };
}

function NoteText({ note }: { note?: { ok: boolean; text: string } }) {
  if (!note) return null;
  return (
    <span role="status" className={`text-[11px] ${note.ok ? 'text-ink-2' : 'text-critical'}`}>
      {note.text}
    </span>
  );
}

function NumberRow({
  field,
  state,
  token,
  onSaved,
}: {
  field: (typeof NUMBER_FIELDS)[number];
  state?: SettingState;
  token: string;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState<string | undefined>();
  const { busy, note, save, clearNote } = useSave(field.name, token, onSaved);
  const text = draft ?? state?.effective ?? '';
  const n = /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;
  const valid = Number.isInteger(n) && n >= field.min && n <= field.max;
  const dirty = state !== undefined && text.trim() !== state.effective;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={field.name} className="w-16 text-[11px] text-ink-muted">
          {field.label}
        </label>
        <input
          id={field.name}
          type="number"
          inputMode="numeric"
          min={field.min}
          max={field.max}
          step={1}
          value={text}
          disabled={busy || !state}
          onChange={(e) => {
            setDraft(e.target.value);
            clearNote();
          }}
          aria-invalid={!valid}
          className="num w-32 rounded-[3px] border border-hair bg-plane px-1.5 py-1 text-[11px] text-ink"
        />
        <span className="num text-[11px] text-ink-2">{valid ? fmtUsd(n) : `${fmtUsd(field.min)} to ${fmtUsd(field.max)}`}</span>
        <button
          type="button"
          className={btn}
          disabled={busy || !dirty || !valid}
          onClick={() => void save(String(n), () => setDraft(undefined))}
        >
          {busy ? 'Saving…' : 'Save'}
        </button>
        <span className="text-[11px] text-ink-muted">
          current:{' '}
          <span className="num text-ink-2">
            {state ? (state.value !== null ? fmtUsd(state.value) : `unset (${fmtUsd(state.effective)})`) : '…'}
          </span>
        </span>
        <NoteText note={note} />
      </div>
      <p className="pl-[72px] text-[11px] text-ink-muted">{field.hint}</p>
    </div>
  );
}

function ChainsRow({ state, token, onSaved }: { state?: SettingState; token: string; onSaved: () => void }) {
  const [draft, setDraft] = useState<string[] | undefined>();
  const { busy, note, save, clearNote } = useSave('PROVENANCE_CHAINS', token, onSaved);
  const saved = chainsOf(state?.effective);
  const picked = draft ?? saved;
  const ordered = CHAIN_OPTIONS.filter((c) => picked.includes(c));
  const dirty = state !== undefined && ordered.join(',') !== saved.join(',');
  const toggle = (c: string) => {
    setDraft(picked.includes(c) ? picked.filter((x) => x !== c) : [...picked, c]);
    clearNote();
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span id="chains-label" className="w-16 text-[11px] text-ink-muted">
          Chains
        </span>
        <div role="group" aria-labelledby="chains-label" className="flex flex-wrap gap-x-3 gap-y-1">
          {CHAIN_OPTIONS.map((c) => (
            <label key={c} className="num inline-flex items-center gap-1 text-[11px] text-ink-2">
              <input
                type="checkbox"
                checked={picked.includes(c)}
                disabled={busy || !state}
                onChange={() => toggle(c)}
              />
              {c}
            </label>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-[72px]">
        <button
          type="button"
          className={btn}
          disabled={busy || !dirty}
          onClick={() => void save(ordered.join(','), () => setDraft(undefined))}
        >
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          className={btn}
          disabled={busy || !state}
          onClick={() => {
            setDraft(['solana', 'ethereum', 'base']);
            clearNote();
          }}
          title="Select solana, ethereum and base (then Save)"
        >
          solana, ethereum, base
        </button>
        <span className="text-[11px] text-ink-muted">
          current:{' '}
          <span className="num text-ink-2">
            {state ? (state.value ? state.value : 'unset (every chain the feeds return)') : '…'}
          </span>
        </span>
        <NoteText note={note} />
      </div>
      <p className="pl-[72px] text-[11px] text-ink-muted">
        Chains the trending lane scans. Nothing selected means every chain the feeds return, which is mostly Solana;
        saving an empty selection unsets the variable. Ethereum, then Base, fill the per-run cap first regardless of order.
      </p>
    </div>
  );
}

export function SettingsPanel() {
  const token = useAdminToken();
  const [settings, setSettings] = useState<Record<string, SettingState> | undefined>();
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    const r = await settingsRequest(token);
    if (r.ok) {
      setSettings(r.settings);
      setError('');
    } else {
      setError(r.message);
    }
  }, [token]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  if (!token) return null;
  return (
    <section className="flex flex-col gap-2 rounded-[3px] border border-hair bg-surface px-3 py-2" aria-label="Run settings">
      <h2 className="text-[12px] text-ink">Run settings</h2>
      {error && (
        <span role="status" className="text-[11px] text-critical">
          {error}
        </span>
      )}
      {SETTING_FIELDS.map((f) => (
        <SettingRow key={f.name} field={f} state={settings?.[f.name]} token={token} onSaved={load} />
      ))}
      {NUMBER_FIELDS.map((f) => (
        <NumberRow key={f.name} field={f} state={settings?.[f.name]} token={token} onSaved={load} />
      ))}
      <ChainsRow state={settings?.PROVENANCE_CHAINS} token={token} onSaved={load} />
      <p className="text-[11px] text-ink-muted">
        Liquidity, market cap and chains are stored as GitHub repository variables; /live follows them within about five
        minutes.
      </p>
    </section>
  );
}
