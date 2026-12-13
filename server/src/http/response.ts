import { stringifyOmitNull } from '../util/json.ts';

const JSON_TYPE = 'application/json; charset=utf-8';

export function json(body: unknown, status = 200, headers?: ConstructorParameters<typeof Headers>[0]): Response {
  const h = new Headers(headers);
  h.set('content-type', JSON_TYPE);
  return new Response(JSON.stringify(body), { status, headers: h });
}

export function jellyfinJson(body: unknown, status = 200): Response {
  return new Response(stringifyOmitNull(body), { status, headers: { 'content-type': JSON_TYPE } });
}

export function errorJson(status: number, message: string): Response {
  return json({ error: message }, status);
}

export function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

export function empty(status = 204): Response {
  return new Response(null, { status });
}

export function withCors(response: Response, request: Request): Response {
  if (!request.headers.has('origin')) return response;
  // Upstream fetch responses have immutable headers, so copy first.
  const copy = new Response(response.body, response);
  copy.headers.set('access-control-allow-origin', '*');
  return copy;
}

export function preflight(request: Request): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': request.headers.get('access-control-request-method') ?? 'GET, POST, PUT, DELETE, HEAD, OPTIONS',
      'access-control-allow-headers': request.headers.get('access-control-request-headers') ?? '*',
      'access-control-max-age': '86400',
    },
  });
}
