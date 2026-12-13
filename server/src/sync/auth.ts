import type { Handler } from '../http/context.ts';
import { bearerToken } from '../http/request.ts';
import { errorJson } from '../http/response.ts';
import { constantTimeEqual } from '../util/crypto.ts';

export function adminAuth(handler: Handler): Handler {
  return ctx => {
    const secret = ctx.deps.secret('ADMIN_SECRET');
    if (!secret) return errorJson(503, 'ADMIN_SECRET 未设置');
    const token = bearerToken(ctx.req);
    if (token === null || !constantTimeEqual(token, secret)) return errorJson(401, '管理授权无效');
    return handler(ctx);
  };
}
