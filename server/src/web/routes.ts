import type { Ctx, Handler } from '../http/context.ts';
import { errorJson, json, redirect } from '../http/response.ts';
import type { Router } from '../http/router.ts';

const IMMUTABLE = 'public, max-age=31536000, immutable';
const NO_CACHE = 'no-cache';

function asset(body: ArrayBuffer, type: string, cache: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': type, 'cache-control': cache } });
}

async function serveWeb(ctx: Ctx): Promise<Response> {
  if (/^\/web$/i.test(ctx.url.pathname)) return redirect('/web/');
  const path = ctx.params.path ?? '';
  if (path.split('/').some(s => s === '..')) return errorJson(404, '网页未部署');

  if (path === 'config.json') {
    const config = { defaultServerURLs: [ctx.url.origin], allowServerSelection: false, routerMode: 'hash' };
    const response = json(config);
    response.headers.set('cache-control', NO_CACHE);
    return response;
  }

  const web = ctx.deps.web;
  if (web) {
    if (path !== '') {
      const file = await web.get(path);
      if (file) return asset(file.body, file.contentType, path.includes('assets/') ? IMMUTABLE : NO_CACHE);
    }
    const index = await web.get('index.html');
    if (index) return asset(index.body, index.contentType, NO_CACHE);
  }
  return errorJson(404, '网页未部署');
}

export function registerWebRoutes(router: Router<Handler>): void {
  router.add('GET', '/', () => redirect('/web/'));
  router.add('GET', '/web/{*path}', serveWeb);
}
