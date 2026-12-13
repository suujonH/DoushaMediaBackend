// AWS Signature V4 for S3 (query-string presign and header signing) on WebCrypto only.
// Intentionally self-contained: no imports from the rest of the project.

export interface AwsCredentials { accessKeyId: string; secretAccessKey: string; sessionToken: string | null }
export interface SignTarget { method: string; url: URL; region: string; service: string }

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

const ALGORITHM = 'AWS4-HMAC-SHA256';
const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const raw = typeof key === 'string' ? encoder.encode(key) : key;
  const k = await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(data)));
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))));
}

export function uriEncode(value: string, encodeSlash: boolean): string {
  let out = '';
  for (const b of encoder.encode(value)) {
    const c = b;
    if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39)
      || c === 0x2d || c === 0x5f || c === 0x2e || c === 0x7e || (c === 0x2f && !encodeSlash)) {
      out += String.fromCharCode(c);
    } else {
      out += '%' + c.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

export function amzDate(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

export async function signingKey(secret: string, date8: string, region: string, service: string): Promise<Uint8Array> {
  const kDate = await hmac('AWS4' + secret, date8);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0; // inputs are ASCII after encoding
}

function canonicalQuery(url: URL): string {
  const pairs: [string, string][] = [];
  for (const [k, v] of url.searchParams) pairs.push([uriEncode(k, true), uriEncode(v, true)]);
  pairs.sort((a, b) => compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

export function canonicalRequest(method: string, url: URL, headers: Record<string, string>, signedHeaders: string[], payloadHash: string): string {
  const path = url.pathname === '' ? '/' : url.pathname;
  let headerBlock = '';
  for (const name of signedHeaders) {
    const value = (headers[name] ?? '').trim().replace(/\s+/g, ' ');
    headerBlock += `${name}:${value}\n`;
  }
  return [method, path, canonicalQuery(url), headerBlock, signedHeaders.join(';'), payloadHash].join('\n');
}

async function sign(canonical: string, credentials: AwsCredentials, target: SignTarget, stamp: string): Promise<{ signature: string; scope: string }> {
  const date8 = stamp.slice(0, 8);
  const scope = `${date8}/${target.region}/${target.service}/aws4_request`;
  const stringToSign = `${ALGORITHM}\n${stamp}\n${scope}\n${await sha256Hex(canonical)}`;
  const key = await signingKey(credentials.secretAccessKey, date8, target.region, target.service);
  return { signature: toHex(await hmac(key, stringToSign)), scope };
}

export async function presign(target: SignTarget, credentials: AwsCredentials, expiresSeconds: number, now: Date): Promise<string> {
  const expires = Math.min(604800, Math.max(1, Math.floor(expiresSeconds)));
  const stamp = amzDate(now);
  const date8 = stamp.slice(0, 8);
  const url = new URL(target.url.toString());
  const p = url.searchParams;
  p.set('X-Amz-Algorithm', ALGORITHM);
  p.set('X-Amz-Credential', `${credentials.accessKeyId}/${date8}/${target.region}/${target.service}/aws4_request`);
  p.set('X-Amz-Date', stamp);
  p.set('X-Amz-Expires', String(expires));
  p.set('X-Amz-SignedHeaders', 'host');
  if (credentials.sessionToken) p.set('X-Amz-Security-Token', credentials.sessionToken);
  const canonical = canonicalRequest(target.method, url, { host: url.host }, ['host'], UNSIGNED_PAYLOAD);
  const { signature } = await sign(canonical, credentials, target, stamp);
  return `${url.origin}${url.pathname}?${canonicalQuery(url)}&X-Amz-Signature=${signature}`;
}

export async function signHeaders(target: SignTarget, credentials: AwsCredentials, headers: Record<string, string>, payloadHash: string, now: Date): Promise<Record<string, string>> {
  const stamp = amzDate(now);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  out['x-amz-date'] = stamp;
  out['x-amz-content-sha256'] = payloadHash;
  if (credentials.sessionToken) out['x-amz-security-token'] = credentials.sessionToken;
  const all: Record<string, string> = { ...out, host: target.url.host };
  const signedHeaders = Object.keys(all).sort();
  const canonical = canonicalRequest(target.method, target.url, all, signedHeaders, payloadHash);
  const { signature, scope } = await sign(canonical, credentials, target, stamp);
  out['authorization'] = `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope},SignedHeaders=${signedHeaders.join(';')},Signature=${signature}`;
  return out;
}
