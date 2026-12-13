import type { Db } from '../db/db.ts';
import { HttpError } from '../http/errors.ts';
import { randomToken } from '../util/crypto.ts';

export const LEASE_MS = 300_000;

export type LeaseResult =
  | { ok: true; token: string; expiresAt: number }
  | { ok: false; holder: string; expiresAt: number };

interface LeaseRow { CenterId: string | null; Token: string | null; ExpiresAt: number | null }

const readLease = (db: Db): Promise<LeaseRow | null> =>
  db.first<LeaseRow>('SELECT CenterId, Token, ExpiresAt FROM SyncLease WHERE Id = 1');

const conflict = (row: LeaseRow | null): LeaseResult => ({ ok: false, holder: row?.CenterId ?? '', expiresAt: Number(row?.ExpiresAt ?? 0) });

export async function acquireLease(db: Db, centerId: string, token: string | null, now: number): Promise<LeaseResult> {
  const current = await readLease(db);
  if (current && Number(current.ExpiresAt) > now && current.CenterId !== centerId) return conflict(current);
  const reuse = current !== null && current.CenterId === centerId && token !== null && token === current.Token;
  const newToken = reuse ? token : randomToken();
  const expiresAt = now + LEASE_MS;
  const result = await db.run(
    'INSERT INTO SyncLease (Id, CenterId, Token, ExpiresAt) VALUES (1, ?, ?, ?) ON CONFLICT (Id) DO UPDATE SET CenterId = excluded.CenterId, Token = excluded.Token, ExpiresAt = excluded.ExpiresAt WHERE SyncLease.ExpiresAt <= ? OR SyncLease.CenterId = ?',
    centerId, newToken, expiresAt, now, centerId);
  if (result.changes === 0) return conflict(await readLease(db));
  return { ok: true, token: newToken, expiresAt };
}

/** null = lease valid (and extended); otherwise the current holder. */
export async function useLease(db: Db, token: string, now: number): Promise<null | { holder: string; expiresAt: number }> {
  const result = await db.run('UPDATE SyncLease SET ExpiresAt = ? WHERE Id = 1 AND Token = ? AND ExpiresAt > ?', now + LEASE_MS, token, now);
  if (result.changes === 1) return null;
  const row = await readLease(db);
  return { holder: row?.CenterId ?? '', expiresAt: Number(row?.ExpiresAt ?? 0) };
}

export async function requireLease(db: Db, token: unknown, now: number): Promise<void> {
  // A non-string or empty token never matches (Token is NOT NULL and non-empty), so it takes the same failure path.
  const failure = await useLease(db, typeof token === 'string' ? token : '', now);
  if (failure) throw new HttpError(409, '同步租约无效', failure);
}
