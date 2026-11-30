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

type SettingName = 'CADENCE_MODE' | 'RESEARCH_MODE';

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
    </section>
  );
}
