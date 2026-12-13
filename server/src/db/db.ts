export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;
export interface Stmt { sql: string; params: SqlValue[] }
export const stmt = (sql: string, ...params: SqlValue[]): Stmt => ({ sql, params });

export interface Db {
  all<T = Row>(sql: string, ...params: SqlValue[]): Promise<T[]>;
  first<T = Row>(sql: string, ...params: SqlValue[]): Promise<T | null>;
  run(sql: string, ...params: SqlValue[]): Promise<{ changes: number }>;
  batch(stmts: Stmt[]): Promise<{ changes: number }[]>; // atomic; [] -> []
}
