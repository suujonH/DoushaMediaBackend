import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Db, Row, SqlValue, Stmt } from './db.ts';

export class SqliteDb implements Db {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF');
  }

  async all<T = Row>(sql: string, ...params: SqlValue[]): Promise<T[]> {
    return this.#db.prepare(sql).all(...params).map(row => ({ ...row }) as T);
  }

  async first<T = Row>(sql: string, ...params: SqlValue[]): Promise<T | null> {
    const row = this.#db.prepare(sql).get(...params);
    return row === undefined ? null : ({ ...row } as T);
  }

  async run(sql: string, ...params: SqlValue[]): Promise<{ changes: number }> {
    const result = this.#db.prepare(sql).run(...params);
    return { changes: Number(result.changes) };
  }

  async batch(stmts: Stmt[]): Promise<{ changes: number }[]> {
    if (stmts.length === 0) return [];
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const out: { changes: number }[] = [];
      for (const s of stmts) {
        const st = this.#db.prepare(s.sql);
        if (st.columns().length > 0) {
          st.all(...s.params);
          out.push({ changes: 0 });
        } else {
          out.push({ changes: Number(st.run(...s.params).changes) });
        }
      }
      this.#db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.#db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }
}
