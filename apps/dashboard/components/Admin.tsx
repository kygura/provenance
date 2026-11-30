'use client';

import { useCallback, useState, useSyncExternalStore } from 'react';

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
