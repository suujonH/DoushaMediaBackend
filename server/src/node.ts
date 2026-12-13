import { createServer } from 'node:http';
import { createApp } from './app.ts';
import { SqliteDb } from './db/sqlite.ts';
import { DirWebAssets } from './node/dirAssets.ts';
import { discardUnreadBody, toRequest, writeResponse } from './node/http.ts';

const env = process.env;
const host = env.DOUSHA_HOST || '0.0.0.0';
const port = Number(env.DOUSHA_PORT || 8096);
const publicUrl = env.DOUSHA_PUBLIC_URL || null;

if (!env.ADMIN_SECRET) {
  console.warn('警告：未设置 ADMIN_SECRET，MediaCenter 将无法同步数据到此服务。');
}

const app = createApp({
  db: new SqliteDb(env.DOUSHA_DB || './data/dousha.db'),
  secret: name => process.env[name],
  web: env.DOUSHA_WEB_DIR ? new DirWebAssets(env.DOUSHA_WEB_DIR) : null,
  serverName: env.DOUSHA_SERVER_NAME || 'DoushaMedia',
  now: Date.now,
  fetch: r => fetch(r),
});

const server = createServer((req, res) => {
  void (async () => {
    try {
      const request = toRequest(req, publicUrl);
      const response = await app.fetch(request);
      await discardUnreadBody(request);
      await writeResponse(res, response);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  })();
});

server.listen(port, host, () => {
  const address = server.address();
  const actual = typeof address === 'object' && address ? address.port : port;
  console.log(`DoushaMedia server listening on http://${host}:${actual}`);
});
