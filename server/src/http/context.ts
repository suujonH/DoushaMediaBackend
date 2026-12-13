import type { AppDeps, AuthSession } from '../env.ts';
import { HttpError } from './errors.ts';
import { Query } from './request.ts';
import { errorJson, json } from './response.ts';
import type { Router } from './router.ts';

export interface Ctx {
  req: Request;
  url: URL;
  params: Record<string, string>;
  query: Query;
  deps: AppDeps;
  session: AuthSession | null;
}

export type Handler = (ctx: Ctx) => Response | Promise<Response>;

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) return json(error.body, error.status);
  console.error(error);
  return errorJson(500, error instanceof Error ? error.message : String(error));
}

export async function dispatch(router: Router<Handler>, deps: AppDeps, request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const found = router.match(request.method, url.pathname);
  if (!found) return null;
  const ctx: Ctx = { req: request, url, params: found.params, query: new Query(url.searchParams), deps, session: null };
  let res: Response;
  try {
    res = await found.handler(ctx);
  } catch (e) {
    res = errorResponse(e);
  }
  if (request.method === 'HEAD') return new Response(null, { status: res.status, headers: res.headers });
  return res;
}
