import { createApp } from './app.ts';
import type { App } from './app.ts';
import { D1Db } from './db/d1.ts';
import { KvWebAssets } from './web/assets.ts';

export interface Env {
  DB: D1Database;
  WEB: KVNamespace;
  SERVER_NAME?: string;
  ADMIN_SECRET?: string;
  [name: string]: unknown;
}

let cached: { env: Env; app: App } | null = null;

function appFor(env: Env): App {
  if (cached?.env !== env) {
    cached = {
      env,
      app: createApp({
        db: new D1Db(env.DB),
        secret: name => (typeof env[name] === 'string' ? (env[name] as string) : undefined),
        web: new KvWebAssets(env.WEB, Date.now),
        serverName: env.SERVER_NAME ?? 'DoushaMedia',
        now: Date.now,
        fetch: r => fetch(r),
      }),
    };
  }
  return cached.app;
}

function isSocketUpgrade(request: Request): boolean {
  return new URL(request.url).pathname.toLowerCase() === '/socket'
    && (request.headers.get('Upgrade') ?? '').toLowerCase() === 'websocket';
}

function acceptSocket(): Response {
  const pair = new WebSocketPair();
  const server = pair[1];
  server.accept();
  server.send(JSON.stringify({ MessageType: 'ForceKeepAlive', Data: 60 }));
  server.addEventListener('message', event => {
    if (typeof event.data === 'string' && event.data.includes('KeepAlive')) {
      server.send(JSON.stringify({ MessageType: 'KeepAlive' }));
    }
  });
  server.addEventListener('close', () => { try { server.close(); } catch { /* already closed */ } });
  return new Response(null, { status: 101, webSocket: pair[0] } as unknown as ResponseInit);
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    if (isSocketUpgrade(request)) return acceptSocket();
    return appFor(env).fetch(request);
  },
};
