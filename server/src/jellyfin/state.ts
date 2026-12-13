import type { Db, Stmt } from '../db/db.ts';
import { stmt } from '../db/db.ts';
import type { TokenRecord, UserRecord } from '../env.ts';
import { base64, constantTimeEqual, fromBase64, hex, pbkdf2Sha256, randomUuidN } from '../util/crypto.ts';

export type { TokenRecord, UserRecord };

export interface UserItemData {
  itemId: string;
  playbackPositionTicks: number;
  playCount: number;
  played: boolean;
  isFavorite: boolean;
  lastPlayedAt: number | null;
}

const ITERATIONS = 100_000;
const USER_COLUMNS = 'Id, Name, PasswordHash, IsAdmin, CreatedAt, LastLoginAt, LastActivityAt';
const TOKEN_COLUMNS = 'Token, UserId, DeviceId, DeviceName, Client, AppVersion, CreatedAt, LastSeenAt';

type Raw = Record<string, string | number | null>;

function toUser(r: Raw): UserRecord {
  return {
    id: r.Id as string,
    name: r.Name as string,
    passwordHash: (r.PasswordHash as string | null) ?? null,
    isAdmin: Number(r.IsAdmin) !== 0,
    createdAt: Number(r.CreatedAt),
    lastLoginAt: r.LastLoginAt === null ? null : Number(r.LastLoginAt),
    lastActivityAt: r.LastActivityAt === null ? null : Number(r.LastActivityAt),
  };
}

function toToken(r: Raw): TokenRecord {
  return {
    token: r.Token as string,
    userId: r.UserId as string,
    deviceId: (r.DeviceId as string | null) ?? null,
    deviceName: (r.DeviceName as string | null) ?? null,
    client: (r.Client as string | null) ?? null,
    appVersion: (r.AppVersion as string | null) ?? null,
    createdAt: Number(r.CreatedAt),
    lastSeenAt: Number(r.LastSeenAt),
  };
}

export function hasPassword(user: UserRecord): boolean {
  return !!user.passwordHash;
}

// Format is shared with the C# backend: pbkdf2-sha256$<iterations>$<salt base64>$<hash base64>.
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2Sha256(password, salt, ITERATIONS, 32);
  return `pbkdf2-sha256$${ITERATIONS}$${base64(salt)}$${base64(hash)}`;
}

export async function verifyPassword(user: UserRecord, password: string | null | undefined): Promise<boolean> {
  if (!user.passwordHash) return !password;
  const parts = user.passwordHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256' || !/^\d+$/.test(parts[1])) return false;
  const iterations = Number(parts[1]);
  if (iterations < 1) return false;
  try {
    const salt = fromBase64(parts[2]);
    const expected = fromBase64(parts[3]);
    const actual = await pbkdf2Sha256(password ?? '', salt, iterations, expected.length);
    return constantTimeEqual(hex(actual), hex(expected));
  } catch {
    return false;
  }
}

// Backend-owned state: users, access tokens, play state and display preferences.
export class StateStore {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number) {
    this.db = db;
    this.now = now;
  }

  // Stable server id (Jellyfin "N" format); created by ensureSchema.
  async getServerId(): Promise<string> {
    const row = await this.db.first<{ Value: string }>("SELECT Value FROM SyncMeta WHERE Key = 'ServerId'");
    return row?.Value ?? '';
  }

  // ---- Users ----

  async getUsers(): Promise<UserRecord[]> {
    return (await this.db.all<Raw>(`SELECT ${USER_COLUMNS} FROM User ORDER BY Name`)).map(toUser);
  }

  async hasUsers(): Promise<boolean> {
    const r = await this.db.first<{ c: number }>('SELECT count(*) AS c FROM User');
    return Number(r?.c ?? 0) > 0;
  }

  // True once an administrator exists (the first-run wizard is then closed).
  async hasAdmin(): Promise<boolean> {
    const r = await this.db.first<{ c: number }>('SELECT count(*) AS c FROM User WHERE IsAdmin = 1');
    return Number(r?.c ?? 0) > 0;
  }

  async getUser(id: string): Promise<UserRecord | null> {
    const r = await this.db.first<Raw>(`SELECT ${USER_COLUMNS} FROM User WHERE Id = ?`, id);
    return r ? toUser(r) : null;
  }

  async getUserByName(name: string): Promise<UserRecord | null> {
    const r = await this.db.first<Raw>(`SELECT ${USER_COLUMNS} FROM User WHERE Name = ?`, name);
    return r ? toUser(r) : null;
  }

  async createUser(name: string, password: string | null, isAdmin: boolean): Promise<UserRecord> {
    const user: UserRecord = {
      id: randomUuidN(), name, passwordHash: password ? await hashPassword(password) : null,
      isAdmin, createdAt: this.now(), lastLoginAt: null, lastActivityAt: null,
    };
    await this.db.run('INSERT INTO User (Id, Name, PasswordHash, IsAdmin, CreatedAt) VALUES (?, ?, ?, ?, ?)',
      user.id, name, user.passwordHash, isAdmin ? 1 : 0, user.createdAt);
    return user;
  }

  async setPassword(userId: string, password: string | null): Promise<void> {
    await this.db.run('UPDATE User SET PasswordHash = ? WHERE Id = ?', password ? await hashPassword(password) : null, userId);
  }

  async setAdmin(userId: string, isAdmin: boolean): Promise<void> {
    await this.db.run('UPDATE User SET IsAdmin = ? WHERE Id = ?', isAdmin ? 1 : 0, userId);
  }

  async revokeTokens(userId: string): Promise<void> {
    await this.db.run('DELETE FROM Token WHERE UserId = ?', userId);
  }

  async setName(userId: string, name: string): Promise<void> {
    await this.db.run('UPDATE User SET Name = ? WHERE Id = ?', name, userId);
  }

  async adminCount(): Promise<number> {
    const r = await this.db.first<{ c: number }>('SELECT count(*) AS c FROM User WHERE IsAdmin = 1');
    return Number(r?.c ?? 0);
  }

  // Tokens carry no foreign key (D1 schema), so the cascade is explicit and atomic.
  async deleteUser(userId: string): Promise<void> {
    await this.db.batch([
      stmt('DELETE FROM Token WHERE UserId = ?', userId),
      stmt('DELETE FROM UserData WHERE UserId = ?', userId),
      stmt('DELETE FROM DisplayPreferences WHERE UserId = ?', userId),
      stmt('DELETE FROM User WHERE Id = ?', userId),
    ]);
  }

  // ---- Tokens ----

  async createToken(userId: string, deviceId: string | null, deviceName: string | null, client: string | null, appVersion: string | null): Promise<TokenRecord> {
    const token = hex(crypto.getRandomValues(new Uint8Array(16)));
    const now = this.now();
    const stmts: Stmt[] = [];
    // One token per user and device, as Jellyfin does.
    if (deviceId) stmts.push(stmt('DELETE FROM Token WHERE UserId = ? AND DeviceId = ?', userId, deviceId));
    stmts.push(
      stmt('INSERT INTO Token (Token, UserId, DeviceId, DeviceName, Client, AppVersion, CreatedAt, LastSeenAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        token, userId, deviceId, deviceName, client, appVersion, now, now),
      stmt('UPDATE User SET LastLoginAt = ?, LastActivityAt = ? WHERE Id = ?', now, now, userId),
    );
    await this.db.batch(stmts);
    return { token, userId, deviceId, deviceName, client, appVersion, createdAt: now, lastSeenAt: now };
  }

  async getToken(token: string): Promise<TokenRecord | null> {
    const r = await this.db.first<Raw>(`SELECT ${TOKEN_COLUMNS} FROM Token WHERE Token = ?`, token);
    return r ? toToken(r) : null;
  }

  async getTokens(userId: string | null): Promise<TokenRecord[]> {
    const rows = userId === null
      ? await this.db.all<Raw>(`SELECT ${TOKEN_COLUMNS} FROM Token ORDER BY LastSeenAt DESC`)
      : await this.db.all<Raw>(`SELECT ${TOKEN_COLUMNS} FROM Token WHERE UserId = ? ORDER BY LastSeenAt DESC`, userId);
    return rows.map(toToken);
  }

  async touchToken(token: string): Promise<void> {
    const now = this.now();
    await this.db.batch([
      stmt('UPDATE Token SET LastSeenAt = ? WHERE Token = ?', now, token),
      stmt('UPDATE User SET LastActivityAt = ? WHERE Id = (SELECT UserId FROM Token WHERE Token = ?)', now, token),
    ]);
  }

  async deleteToken(token: string): Promise<void> {
    await this.db.run('DELETE FROM Token WHERE Token = ?', token);
  }

  // ---- User data ----

  async getUserData(userId: string): Promise<Map<string, UserItemData>> {
    const rows = await this.db.all<Raw>(
      'SELECT ItemId, PositionTicks, PlayCount, Played, IsFavorite, LastPlayedAt FROM UserData WHERE UserId = ?', userId);
    const map = new Map<string, UserItemData>();
    for (const r of rows) {
      const itemId = r.ItemId as string;
      map.set(itemId, {
        itemId,
        playbackPositionTicks: Number(r.PositionTicks),
        playCount: Number(r.PlayCount),
        played: Number(r.Played) !== 0,
        isFavorite: Number(r.IsFavorite) !== 0,
        lastPlayedAt: r.LastPlayedAt === null ? null : Number(r.LastPlayedAt),
      });
    }
    return map;
  }

  // Reads, changes and writes the play state of one or more items; all writes go in one batch.
  async updateUserData(userId: string, itemIds: Iterable<string>, change: (data: UserItemData) => void): Promise<void> {
    const stmts: Stmt[] = [];
    const seen = new Set<string>();
    for (const itemId of itemIds) {
      if (seen.has(itemId)) continue;
      seen.add(itemId);
      const data: UserItemData = { itemId, playbackPositionTicks: 0, playCount: 0, played: false, isFavorite: false, lastPlayedAt: null };
      const r = await this.db.first<Raw>(
        'SELECT PositionTicks, PlayCount, Played, IsFavorite, LastPlayedAt FROM UserData WHERE UserId = ? AND ItemId = ?', userId, itemId);
      if (r) {
        data.playbackPositionTicks = Number(r.PositionTicks);
        data.playCount = Number(r.PlayCount);
        data.played = Number(r.Played) !== 0;
        data.isFavorite = Number(r.IsFavorite) !== 0;
        data.lastPlayedAt = r.LastPlayedAt === null ? null : Number(r.LastPlayedAt);
      }
      change(data);
      stmts.push(stmt(
        `INSERT INTO UserData (UserId, ItemId, PositionTicks, PlayCount, Played, IsFavorite, LastPlayedAt) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (UserId, ItemId) DO UPDATE SET PositionTicks = excluded.PositionTicks, PlayCount = excluded.PlayCount,
           Played = excluded.Played, IsFavorite = excluded.IsFavorite, LastPlayedAt = excluded.LastPlayedAt`,
        userId, itemId, data.playbackPositionTicks, data.playCount, data.played ? 1 : 0, data.isFavorite ? 1 : 0, data.lastPlayedAt));
    }
    await this.db.batch(stmts);
  }

  // ---- Display preferences ----

  async getDisplayPreferences(userId: string, prefId: string, client: string): Promise<string | null> {
    const r = await this.db.first<{ Json: string }>(
      'SELECT Json FROM DisplayPreferences WHERE UserId = ? AND PrefId = ? AND Client = ?', userId, prefId, client);
    return r?.Json ?? null;
  }

  async setDisplayPreferences(userId: string, prefId: string, client: string, json: string): Promise<void> {
    await this.db.run(
      `INSERT INTO DisplayPreferences (UserId, PrefId, Client, Json) VALUES (?, ?, ?, ?)
       ON CONFLICT (UserId, PrefId, Client) DO UPDATE SET Json = excluded.Json`, userId, prefId, client, json);
  }
}
