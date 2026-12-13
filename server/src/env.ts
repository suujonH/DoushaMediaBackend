import type { Db } from './db/db.ts';

export interface ClientInfo { client: string | null; device: string | null; deviceId: string | null; version: string | null; token: string | null }
export interface UserRecord { id: string; name: string; passwordHash: string | null; isAdmin: boolean; createdAt: number; lastLoginAt: number | null; lastActivityAt: number | null }
export interface TokenRecord { token: string; userId: string; deviceId: string | null; deviceName: string | null; client: string | null; appVersion: string | null; createdAt: number; lastSeenAt: number }
export interface AuthSession { user: UserRecord; tokenRecord: TokenRecord | null; client: ClientInfo; accessToken: string }
export interface WebAsset { body: ArrayBuffer; contentType: string }
export interface WebAssets { get(path: string): Promise<WebAsset | null> }

export interface AppDeps {
  db: Db;
  secret(name: string): string | undefined;
  web: WebAssets | null;
  serverName: string;
  now(): number;
  fetch(request: Request): Promise<Response>; // outbound (storage); tests inject a fake
}
