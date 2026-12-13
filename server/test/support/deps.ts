import type { AppDeps, WebAssets } from '../../src/env.ts';
import { D1Db } from '../../src/db/d1.ts';
import { SqliteDb } from '../../src/db/sqlite.ts';
import type { Db } from '../../src/db/db.ts';
import { FakeD1 } from './fakeD1.ts';

export type DbKind = 'd1' | 'sqlite';
export const DB_KINDS: readonly DbKind[] = ['d1', 'sqlite'];

export interface TestDeps extends AppDeps {
  secrets: Map<string, string>;
  clock: { now: number };
  fake: FakeD1 | null;
  fetchLog: Request[];
  setFetch(handler: (request: Request) => Promise<Response>): void;
}

export function makeDeps(options: { kind?: DbKind; adminSecret?: string | null; web?: WebAssets | null; now?: number } = {}): TestDeps {
  const kind = options.kind ?? 'd1';
  let fake: FakeD1 | null = null;
  let db: Db;
  if (kind === 'd1') {
    fake = new FakeD1();
    db = new D1Db(fake);
  } else {
    db = new SqliteDb(':memory:');
  }
  const secrets = new Map<string, string>();
  const adminSecret = options.adminSecret === undefined ? 'test-admin' : options.adminSecret;
  if (adminSecret !== null) secrets.set('ADMIN_SECRET', adminSecret);
  const clock = { now: options.now ?? 1_700_000_000_000 };
  const fetchLog: Request[] = [];
  let handler: (request: Request) => Promise<Response> = async request => {
    throw new Error('unexpected fetch ' + request.url);
  };
  return {
    db,
    secret: name => secrets.get(name),
    web: options.web ?? null,
    serverName: 'DoushaMedia (test)',
    now: () => clock.now,
    fetch: request => {
      fetchLog.push(request);
      return handler(request);
    },
    secrets,
    clock,
    fake,
    fetchLog,
    setFetch: h => { handler = h; },
  };
}
