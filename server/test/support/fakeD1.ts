import { DatabaseSync } from 'node:sqlite';

export const D1_MAX_PARAMS = 100;
export const D1_MAX_VALUE_BYTES = 2_000_000;
export const D1_MAX_SQL_BYTES = 100_000;

const encoder = new TextEncoder();

class FakeStatement implements D1PreparedStatement {
  readonly owner: FakeD1;
  readonly sql: string;
  readonly values: unknown[];

  constructor(owner: FakeD1, sql: string, values: unknown[]) {
    this.owner = owner;
    this.sql = sql;
    this.values = values;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new FakeStatement(this.owner, this.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const r = this.owner.execute(this.sql, this.values);
    return (r.rows[0] as T | undefined) ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const r = this.owner.execute(this.sql, this.values);
    return { results: r.rows as T[], success: true, meta: { changes: 0 } };
  }

  async run(): Promise<D1Result> {
    return this.owner.execute(this.sql, this.values).result;
  }
}

export class FakeD1 implements D1Database {
  readonly sqlite: DatabaseSync;
  batchCalls = 0;
  statementCount = 0;
  maxBatchStatements = 0;
  failBatchAt: number | null = null;

  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    this.sqlite.exec('PRAGMA foreign_keys = OFF');
  }

  prepare(sql: string): D1PreparedStatement {
    return new FakeStatement(this, sql, []);
  }

  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    this.batchCalls++;
    this.maxBatchStatements = Math.max(this.maxBatchStatements, statements.length);
    this.sqlite.exec('BEGIN');
    try {
      const out: D1Result[] = [];
      for (const s of statements) {
        const fs = s as FakeStatement;
        const r = this.execute(fs.sql, fs.values);
        out.push(r.result);
      }
      if (this.batchCalls === this.failBatchAt) throw new Error('D1_ERROR: injected failure');
      this.sqlite.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.sqlite.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    this.sqlite.exec(sql);
    return { count: 1, duration: 0 };
  }

  execute(sql: string, values: unknown[]): { rows: Record<string, unknown>[]; result: D1Result } {
    if (encoder.encode(sql).length > D1_MAX_SQL_BYTES) throw new Error('D1_ERROR: statement too long');
    if (values.length > D1_MAX_PARAMS) throw new Error('D1_ERROR: too many SQL variables');
    for (const v of values) {
      if (typeof v === 'string') {
        if (encoder.encode(v).length > D1_MAX_VALUE_BYTES) throw new Error('D1_ERROR: string or blob too big');
      } else if (v !== null && typeof v !== 'number') {
        throw new Error('D1_ERROR: type');
      }
    }
    this.statementCount++;
    const st = this.sqlite.prepare(sql);
    const params = values as (string | number | null)[];
    if (st.columns().length > 0) {
      const rows = st.all(...params).map(r => ({ ...r }));
      return { rows, result: { results: rows, success: true, meta: { changes: 0 } } };
    }
    const r = st.run(...params);
    return {
      rows: [],
      result: { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } },
    };
  }
}
