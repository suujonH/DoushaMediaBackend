import { ensureSchema } from './db/schema.ts';
import { registerDoushaRoutes } from './dousha/routes.ts';
import { registerAdminUserRoutes } from './admin/users.ts';
import type { AppDeps } from './env.ts';
import { dispatch, errorResponse } from './http/context.ts';
import type { Ctx, Handler } from './http/context.ts';
import { HttpError } from './http/errors.ts';
import { errorJson, preflight, withCors } from './http/response.ts';
import { Router } from './http/router.ts';
import { registerLibraryRoutes } from './jellyfin/library.ts';
import { registerMediaPlaybackRoutes } from './jellyfin/media.ts';
import { registerPlaystateRoutes } from './jellyfin/playstate.ts';
import { registerSystemRoutes } from './jellyfin/system.ts';
import { registerUserRoutes } from './jellyfin/users.ts';
import { registerReportRoutes } from './report/routes.ts';
import { registerMediaRoutes } from './storage/routes.ts';
import { registerSyncRoutes } from './sync/routes.ts';
import { registerWebRoutes } from './web/routes.ts';

export interface App { fetch(request: Request): Promise<Response> }

/** Registers every route module; precedence comes from the router's segment ranks, order only breaks ties. */
export function registerAllRoutes(router: Router<Handler>): void {
  registerSyncRoutes(router);
  registerAdminUserRoutes(router);
  registerReportRoutes(router);
  registerMediaRoutes(router);
  registerDoushaRoutes(router);
  registerSystemRoutes(router);
  registerUserRoutes(router);
  registerLibraryRoutes(router);
  registerMediaPlaybackRoutes(router);
  registerPlaystateRoutes(router);
  registerWebRoutes(router);
}

const INTERNAL_ERROR = 'Internal Server Error';

/** HttpError keeps its body; anything else is logged and answered with a generic 500 (no details leak). */
function internalError(error: unknown): Response {
  if (error instanceof HttpError) return errorResponse(error);
  console.error(error);
  return errorJson(500, INTERNAL_ERROR);
}

export function createApp(deps: AppDeps): App {
  const router = new Router<Handler>();
  registerAllRoutes(router);
  return {
    async fetch(request: Request): Promise<Response> {
      if (request.method === 'OPTIONS') return preflight(request);
      let response: Response;
      try {
        await ensureSchema(deps.db);
        response = (await dispatch(router, deps, request)) ?? errorJson(404, 'Not found');
      } catch (e) {
        response = internalError(e);
      }
      return withCors(response, request);
    },
  };
}
