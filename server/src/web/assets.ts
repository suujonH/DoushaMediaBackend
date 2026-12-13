import type { WebAsset, WebAssets } from '../env.ts';

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  wasm: 'application/wasm',
  webmanifest: 'application/manifest+json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  map: 'application/json',
};

export function contentType(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return TYPES[name.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream';
}

const CURRENT_TTL_MS = 60_000;

/** Web files stored in KV by MediaCenter: `web/current` = version, `web/<version>/<path>` = bytes. */
export class KvWebAssets implements WebAssets {
  private readonly kv: KVNamespace;
  private readonly now: () => number;
  private version: string | null = null;
  private checkedAt = -Infinity;

  constructor(kv: KVNamespace, now: () => number) {
    this.kv = kv;
    this.now = now;
  }

  private async current(): Promise<string | null> {
    const t = this.now();
    if (t - this.checkedAt >= CURRENT_TTL_MS || t < this.checkedAt) {
      const text = await this.kv.get('web/current', 'text');
      this.version = text === null ? null : text.trim();
      this.checkedAt = t;
    }
    return this.version;
  }

  async get(path: string): Promise<WebAsset | null> {
    const version = await this.current();
    if (!version) return null;
    const body = await this.kv.get(`web/${version}/${path}`, 'arrayBuffer');
    return body === null ? null : { body, contentType: contentType(path) };
  }
}
