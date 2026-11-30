import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TokenSnapshot } from '@provenance/core';
import {
  ROUTINE_FILE_VERSION,
  ROUTINE_PROMPT_VERSION,
  ROUTINE_TEXT_LIMIT,
  fireRoutine,
  loadRoutineReport,
  parseRoutineReport,
  reportPath,
  routinePayloadText,
  routineToken,
  type RoutineToken,
} from './routine';

const NOW = new Date('2026-11-30T12:00:00Z');

function snapshot(tokenId = 'solana:Abc123', overrides: Partial<TokenSnapshot> = {}): TokenSnapshot {
  const [chain, address] = tokenId.split(':') as [TokenSnapshot['chain'], string];
  return {
    tokenId,
    chain,
    tokenAddress: address,
    symbol: 'NYAN',
    name: 'Nyan',
    socials: {},
    metrics: { liquidityUsd: 100_000, poolCreatedAt: '2026-11-20T00:00:00Z' },
    pairs: [],
    appearances: [],
    bestRank: 1,
    sourceCount: 1,
    capturedAt: NOW.toISOString(),
    ...overrides,
  };
}

function draft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    anchor: {
      verdict: 'anchored',
      type: 'historical-meme',
      subject: 'Nyan Cat animation',
      anchorDate: '2011-04-02',
      earliestSource: { title: 'Nyan Cat', url: 'https://example.com/nyan', date: '2011-04-02' },
      summary: 'A 2011 animation.',
      confidence: 'high',
    },
    organic: {
      verdict: 'organic',
      outsideTraction: 55,
      signals: [{ kind: 'community-effort', organic: true, detail: 'Community takeover.' }],
      rivals: [],
      summary: 'Carried by a community takeover.',
    },
    memeName: 'Nyan Cat',
    narrativeCluster: 'cat',
    originSummary: 'A 2011 animation.',
    lineage: [{ kind: 'origin', year: 2011, label: 'Nyan Cat published' }],
    priorCycles: [],
    recycleVerdict: 'unclear',
    recycleGeneration: 0,
    memeticDurability: 60,
    culturalReach: 70,
    authenticityScore: 50,
    speculativeSetup: 'Description only.',
    risks: [],
    confidence: 0.6,
    evidence: [
      {
        kind: 'web',
        url: 'https://example.com/nyan',
        title: 'Nyan Cat',
        snippet: 'Published April 2011.',
        retrievedAt: '2026-11-30T10:00:00Z',
        sourceQuality: 0.6,
      },
    ],
    ...overrides,
  };
}

function file(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: ROUTINE_FILE_VERSION,
    tokenId: 'solana:Abc123',
    generatedAt: '2026-11-30T10:00:00Z',
    verdict: 'report',
    report: draft(),
    ...overrides,
  });
}

const opts = { maxAgeHours: 72, now: NOW };

describe('parseRoutineReport', () => {
  test('a valid file becomes a report with code-owned bookkeeping', () => {
    const load = parseRoutineReport(file(), snapshot(), opts);
    expect(load.kind).toBe('report');
    if (load.kind !== 'report') return;
    expect(load.report.tokenId).toBe('solana:Abc123');
    expect(load.report.promptVersion).toBe(ROUTINE_PROMPT_VERSION);
    expect(load.report.usage?.costUsd).toBe(0);
    expect(load.report.generatedAt).toBe('2026-11-30T10:00:00Z');
    expect(load.report.organic?.verdict).toBe('organic');
    // Set in code from the pool time, never taken from the file.
    expect(load.report.anchor?.precedesLaunch).toBeDefined();
  });

  test('a skip file is a judgement, not a report', () => {
    const load = parseRoutineReport(file({ verdict: 'skip', reason: 'no anchor found', report: undefined }), snapshot(), opts);
    expect(load).toEqual({ kind: 'skip', reason: 'no anchor found', generatedAt: '2026-11-30T10:00:00Z' });
  });

  test('older than the reuse window is stale', () => {
    const load = parseRoutineReport(file({ generatedAt: '2026-11-20T10:00:00Z' }), snapshot(), opts);
    expect(load.kind).toBe('stale');
  });

  test('rejects another token, another file version, a future date and broken JSON', () => {
    expect(parseRoutineReport(file({ tokenId: 'solana:Other' }), snapshot(), opts).kind).toBe('invalid');
    expect(parseRoutineReport(file({ schemaVersion: 99 }), snapshot(), opts).kind).toBe('invalid');
    expect(parseRoutineReport(file({ generatedAt: '2026-12-05T00:00:00Z' }), snapshot(), opts).kind).toBe('invalid');
    expect(parseRoutineReport('{not json', snapshot(), opts).kind).toBe('invalid');
    expect(parseRoutineReport(file({ report: { memeName: '' } }), snapshot(), opts).kind).toBe('invalid');
  });

  test('EVM ids match across checksum case; Solana ids do not', () => {
    const evm = snapshot('ethereum:0xabcdef');
    expect(parseRoutineReport(file({ tokenId: 'ethereum:0xABCDEF' }), evm, opts).kind).toBe('report');
    expect(parseRoutineReport(file({ tokenId: 'solana:abc123' }), snapshot(), opts).kind).toBe('invalid');
  });

  test('an uncited report is discounted like an ungrounded API report', () => {
    const cited = parseRoutineReport(file(), snapshot(), opts);
    const uncited = parseRoutineReport(file({ report: draft({ evidence: [] }) }), snapshot(), opts);
    if (cited.kind !== 'report' || uncited.kind !== 'report') throw new Error('expected reports');
    expect(uncited.report.confidence).toBeLessThan(cited.report.confidence);
  });
});

describe('reportPath and loadRoutineReport', () => {
  test('refuses ids that would leave the reports directory', () => {
    expect(reportPath('r', 'solana:../../etc/passwd')).toBeUndefined();
    expect(reportPath('r', 'nochain')).toBeUndefined();
    expect(reportPath('r', 'solana:Abc123')).toBe(join('r', 'solana', 'Abc123.json'));
  });

  test('missing file, then a committed one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'routine-'));
    expect(loadRoutineReport(dir, snapshot(), opts).kind).toBe('missing');
    mkdirSync(join(dir, 'solana'), { recursive: true });
    writeFileSync(join(dir, 'solana', 'Abc123.json'), file());
    expect(loadRoutineReport(dir, snapshot(), opts).kind).toBe('report');
  });
});

describe('payload', () => {
  test('carries market and on-chain facts, drops empty ones', () => {
    const token = routineToken(snapshot(), undefined);
    expect(token.tokenId).toBe('solana:Abc123');
    expect(token.metrics.liquidityUsd).toBe(100_000);
    expect('onchain' in token).toBe(false);
  });

  test('stays under the trigger cap by leaving tokens for the next run', () => {
    const big = (i: number): RoutineToken => ({
      ...routineToken(snapshot(`solana:T${i}`), undefined),
      description: 'x'.repeat(5_000),
    });
    const tokens = Array.from({ length: 20 }, (_, i) => big(i));
    const out = routinePayloadText({ batchId: 'b', runId: 'r', fileVersion: 1, reportsDir: 'research/reports', tokens });
    expect(out.text.length).toBeLessThanOrEqual(ROUTINE_TEXT_LIMIT);
    expect(out.sent.length + out.dropped.length).toBe(20);
    expect(out.dropped.length).toBeGreaterThan(0);
    expect(out.text.startsWith('provenance research batch b')).toBe(true);
  });
});

describe('fireRoutine', () => {
  test('posts the text with the routine token and reads the session url', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const result = await fireRoutine({ triggerUrl: 'https://example.test/fire', triggerToken: 'tok' }, 'hello', async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ type: 'routine_fire', claude_code_session_url: 'https://claude.ai/code/s1' }), {
        status: 200,
      });
    });
    expect(result).toEqual({ ok: true, status: 200, sessionUrl: 'https://claude.ai/code/s1' });
    const headers = seen?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer tok');
    expect(headers['anthropic-version']).toBeDefined();
    expect(JSON.parse(String(seen?.init.body))).toEqual({ text: 'hello' });
  });

  test('never throws: missing config, HTTP errors and network errors come back as results', async () => {
    expect((await fireRoutine({}, 'x')).ok).toBe(false);
    const refused = await fireRoutine({ triggerUrl: 'u', triggerToken: 't' }, 'x', async () => new Response('nope', { status: 429 }));
    expect(refused).toMatchObject({ ok: false, status: 429 });
    const down = await fireRoutine({ triggerUrl: 'u', triggerToken: 't' }, 'x', async () => {
      throw new Error('ECONNRESET');
    });
    expect(down).toMatchObject({ ok: false, error: 'ECONNRESET' });
  });
});
