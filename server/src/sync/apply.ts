// Builds D1-friendly statements that apply sync changes / snapshot rows.
// Each statement binds exactly one parameter (a JSON text read through json_each), so the 100-bound-parameters-per-statement
// limit of D1 never matters; the size limits are handled by chunking rows and grouping statements.
import { BadRequest } from '../http/errors.ts';
import type { Row, SqlValue, Stmt } from '../db/db.ts';
import { SYNC_TABLES, q } from './tables.ts';

export interface Change { table: string; key: SqlValue[]; op: 'U' | 'D'; row: Row | null }

export const MAX_PARAM_BYTES = 900_000;
export const MAX_BATCH_BYTES = 4_000_000;

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

function toRow(columns: readonly string[], key: readonly string[], value: unknown): Row | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const row: Row = {};
  for (const column of columns) {
    const v = Object.hasOwn(source, column) ? source[column] : null;
    if (v === undefined || v === null) row[column] = null;
    else if (typeof v === 'string') row[column] = v;
    else if (typeof v === 'number') {
      if (!Number.isFinite(v)) return null;
      row[column] = v;
    } else if (typeof v === 'boolean') row[column] = v ? 1 : 0;
    else return null;
  }
  for (const k of key) if (row[k] === null) return null;
  return row;
}

export function parseChanges(value: unknown): Change[] {
  if (!Array.isArray(value)) throw new BadRequest('changes 格式错误');
  const result: Change[] = [];
  for (let i = 0; i < value.length; i++) {
    const fail = () => new BadRequest(`第 ${i + 1} 条变更格式错误`);
    const item: unknown = value[i];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw fail();
    const { table, key, op, row } = item as Record<string, unknown>;
    if (typeof table !== 'string' || !Object.hasOwn(SYNC_TABLES, table)) throw fail();
    const def = SYNC_TABLES[table]!;
    if (!Array.isArray(key) || key.length !== def.key.length) throw fail();
    const keyValues: SqlValue[] = [];
    for (const k of key as unknown[]) {
      if (typeof k === 'string' || (typeof k === 'number' && Number.isFinite(k))) keyValues.push(k);
      else throw fail();
    }
    if (op === 'D') {
      result.push({ table, key: keyValues, op: 'D', row: null });
    } else if (op === 'U') {
      const parsed = toRow(def.columns, def.key, row);
      if (parsed === null) throw fail();
      result.push({ table, key: keyValues, op: 'U', row: parsed });
    } else {
      throw fail();
    }
  }
  return result;
}

export function parseRows(table: string, value: unknown): Row[] {
  if (!Object.hasOwn(SYNC_TABLES, table)) throw new BadRequest(`未知的表 ${table}`);
  if (!Array.isArray(value)) throw new BadRequest(`${table} 的行格式错误`);
  const def = SYNC_TABLES[table]!;
  const rows: Row[] = [];
  for (let i = 0; i < value.length; i++) {
    const row = toRow(def.columns, def.key, value[i]);
    if (row === null) throw new BadRequest(`${table} 的第 ${i + 1} 行格式错误`);
    rows.push(row);
  }
  return rows;
}

// Splits already-serialized items into JSON array texts, each at most maxBytes (an oversized item gets its own chunk).
function chunkJson(items: string[], maxBytes: number): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 2;
  for (const item of items) {
    const bytes = byteLength(item) + 1;
    if (current.length > 0 && size + bytes > maxBytes) {
      chunks.push('[' + current.join(',') + ']');
      current = [];
      size = 2;
    }
    current.push(item);
    size += bytes;
  }
  if (current.length > 0) chunks.push('[' + current.join(',') + ']');
  return chunks;
}

const columnList = (columns: readonly string[]): string => columns.map(q).join(', ');

function insertSql(target: string, columns: readonly string[]): string {
  const select = columns.map(c => `json_extract(value, '$."${c}"')`).join(', ');
  return `INSERT INTO ${q(target)} (${columnList(columns)}) SELECT ${select} FROM json_each(?) WHERE true`;
}

function rowTexts(columns: readonly string[], rows: Row[]): string[] {
  return rows.map(row => {
    const normalized: Row = {};
    for (const c of columns) normalized[c] = row[c] ?? null;
    return JSON.stringify(normalized);
  });
}

export function upsertStatements(table: string, rows: Row[], maxBytes: number = MAX_PARAM_BYTES): Stmt[] {
  const def = SYNC_TABLES[table];
  if (!def) throw new Error(`unknown table ${table}`);
  const update = def.columns.filter(c => !def.key.includes(c));
  const conflict = update.length === 0
    ? 'DO NOTHING'
    : 'DO UPDATE SET ' + update.map(c => `${q(c)} = excluded.${q(c)}`).join(', ');
  const sql = `${insertSql(table, def.columns)} ON CONFLICT (${columnList(def.key)}) ${conflict}`;
  return chunkJson(rowTexts(def.columns, rows), maxBytes).map(json => ({ sql, params: [json] }));
}

export function insertStatements(target: string, columns: readonly string[], rows: Row[], maxBytes: number = MAX_PARAM_BYTES): Stmt[] {
  const sql = insertSql(target, columns);
  return chunkJson(rowTexts(columns, rows), maxBytes).map(json => ({ sql, params: [json] }));
}

export function deleteStatements(table: string, keys: SqlValue[][], maxBytes: number = MAX_PARAM_BYTES): Stmt[] {
  const def = SYNC_TABLES[table];
  if (!def) throw new Error(`unknown table ${table}`);
  const sql = def.key.length === 1
    ? `DELETE FROM ${q(table)} WHERE ${q(def.key[0]!)} IN (SELECT json_extract(value, '$[0]') FROM json_each(?))`
    : `DELETE FROM ${q(table)} WHERE (${columnList(def.key)}) IN (SELECT ${def.key.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ')} FROM json_each(?))`;
  return chunkJson(keys.map(k => JSON.stringify(k)), maxBytes).map(json => ({ sql, params: [json] }));
}

export function groupBatches(stmts: Stmt[], maxBytes: number = MAX_BATCH_BYTES): Stmt[][] {
  const groups: Stmt[][] = [];
  let current: Stmt[] = [];
  let size = 0;
  for (const s of stmts) {
    let bytes = 0;
    for (const p of s.params) if (typeof p === 'string') bytes += byteLength(p);
    if (current.length > 0 && size + bytes > maxBytes) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(s);
    size += bytes;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}
