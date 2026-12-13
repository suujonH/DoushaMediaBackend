import type { Db, Row, SqlValue, Stmt } from './db.ts';

export class D1Db implements Db {
  readonly #d1: D1Database;

  constructor(d1: D1Database) {
    this.#d1 = d1;
  }

  async all<T = Row>(sql: string, ...params: SqlValue[]): Promise<T[]> {
    return (await this.#d1.prepare(sql).bind(...params).all<T>()).results;
  }

  async first<T = Row>(sql: string, ...params: SqlValue[]): Promise<T | null> {
    return await this.#d1.prepare(sql).bind(...params).first<T>();
  }

  async run(sql: string, ...params: SqlValue[]): Promise<{ changes: number }> {
    const result = await this.#d1.prepare(sql).bind(...params).run();
    return { changes: result.meta.changes ?? 0 };
  }

  async batch(stmts: Stmt[]): Promise<{ changes: number }[]> {
    if (stmts.length === 0) return [];
    const results = await this.#d1.batch(stmts.map(s => this.#d1.prepare(s.sql).bind(...s.params)));
    return results.map(r => ({ changes: r.meta.changes ?? 0 }));
  }
}
