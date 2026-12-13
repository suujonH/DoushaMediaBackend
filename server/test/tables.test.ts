import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { SYNC_SCHEMA_VERSION, SYNC_TABLES } from '../src/sync/tables.ts';

const contract = new URL('../../../DoushaMediaCenter/DoushaMediaCenter/Sync/SyncContract.cs', import.meta.url);

const names = (list: string): string[] =>
  [...list.matchAll(/"([^"]*)"/g)].map((m) => m[1] as string);

test('SYNC_TABLES matches SyncContract.cs', (t) => {
  if (!existsSync(contract)) {
    t.skip('SyncContract.cs not found');
    return;
  }
  const text = readFileSync(contract, 'utf8');
  const re = /\["(\w+)"\] = \(\[([^\]]*)\],\s*\[([^\]]*)\]\)/g;
  const parsed: Record<string, { key: string[]; columns: string[] }> = {};
  for (const m of text.matchAll(re)) {
    parsed[m[1] as string] = { key: names(m[2] as string), columns: names(m[3] as string) };
  }
  assert.ok(Object.keys(parsed).length > 0, 'no tables parsed');
  assert.deepEqual(Object.keys(SYNC_TABLES), Object.keys(parsed));
  for (const [name, def] of Object.entries(parsed)) {
    const mine = SYNC_TABLES[name]!;
    assert.deepEqual([...mine.key], def.key, `${name} key`);
    assert.deepEqual([...mine.columns], def.columns, `${name} columns`);
  }
  const version = /const int Version = (\d+)/.exec(text);
  assert.ok(version, 'Version not found');
  assert.equal(SYNC_SCHEMA_VERSION, Number(version[1]));
});

test('every key column is a column', () => {
  for (const [name, def] of Object.entries(SYNC_TABLES)) {
    for (const k of def.key) assert.ok(def.columns.includes(k), `${name}.${k}`);
  }
});
