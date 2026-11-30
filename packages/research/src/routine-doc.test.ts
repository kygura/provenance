/**
 * docs/ROUTINE.md restates the report schema for the research routine, which
 * reads that file instead of this package. If the schema gains a field or an
 * allowed value the doc doesn't mention, the routine can't produce it: fail
 * here instead of finding out from a rejected report.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROVENANCE_TOOL_SCHEMA } from './schema';

const DOC = readFileSync(join(import.meta.dir, '../../../docs/ROUTINE.md'), 'utf8');

interface Walked {
  enums: Set<string>;
  fields: Set<string>;
}

function walk(node: unknown, out: Walked): Walked {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out);
    return out;
  }
  if (typeof node !== 'object' || node === null) return out;
  const record = node as Record<string, unknown>;
  if (Array.isArray(record.enum)) for (const value of record.enum) out.enums.add(String(value));
  if (typeof record.properties === 'object' && record.properties !== null) {
    for (const key of Object.keys(record.properties)) out.fields.add(key);
  }
  for (const value of Object.values(record)) walk(value, out);
  return out;
}

const schema = walk(PROVENANCE_TOOL_SCHEMA, { enums: new Set(), fields: new Set() });

describe('docs/ROUTINE.md covers the report schema', () => {
  test('every allowed value is named', () => {
    const missing = [...schema.enums].filter((value) => !DOC.includes(`\`${value}\``));
    expect(missing).toEqual([]);
  });

  test('every field is named', () => {
    const missing = [...schema.fields].filter((field) => !DOC.includes(field));
    expect(missing).toEqual([]);
  });
});
