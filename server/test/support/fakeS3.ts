import { canonicalRequest, signingKey } from '../../src/storage/sigv4.ts';
import type { AwsCredentials } from '../../src/storage/sigv4.ts';
import { hex, hmacSha256, sha256Hex } from '../../src/util/crypto.ts';

export interface FakeObject { body: Uint8Array; contentType: string; etag: string }

const xml = (code: string, status: number): Response =>
  new Response(`<Error><Code>${code}</Code></Error>`, { status, headers: { 'content-type': 'application/xml' } });

// Minimal S3 that verifies SigV4 signatures (header and query-string forms) by recomputing them.
export class FakeS3 {
  readonly objects = new Map<string, FakeObject>();
  readonly requests: Request[] = [];
  readonly credentials: AwsCredentials;
  private readonly buckets = new Set<string>();
  private etagCounter = 0;

  constructor(credentials: AwsCredentials = { accessKeyId: 'minio', secretAccessKey: 'minio-secret', sessionToken: null }) {
    this.credentials = credentials;
  }

  put(bucket: string, key: string, body: string | Uint8Array, contentType = 'application/octet-stream'): void {
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
    this.buckets.add(bucket);
    this.objects.set(`${bucket}/${key}`, { body: bytes, contentType, etag: `"etag-${++this.etagCounter}"` });
  }

  /** Returns null when the signature is valid, otherwise a reason. */
  private async verify(request: Request, url: URL): Promise<string | null> {
    const cred = this.credentials;
    let scopeText: string;
    let stamp: string;
    let signedNames: string[];
    let signature: string;
    let payloadHash: string;
    const headers: Record<string, string> = {};
    let canonicalUrl = url;
    const auth = request.headers.get('authorization');
    if (url.searchParams.has('X-Amz-Signature')) {
      const p = url.searchParams;
      if (p.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') return 'algorithm';
      const credential = p.get('X-Amz-Credential') ?? '';
      const slash = credential.indexOf('/');
      if (credential.slice(0, slash) !== cred.accessKeyId) return 'access key';
      scopeText = credential.slice(slash + 1);
      stamp = p.get('X-Amz-Date') ?? '';
      signedNames = (p.get('X-Amz-SignedHeaders') ?? '').split(';');
      signature = p.get('X-Amz-Signature') ?? '';
      if (!/^\d+$/.test(p.get('X-Amz-Expires') ?? '')) return 'expires';
      if ((p.get('X-Amz-Security-Token') ?? null) !== cred.sessionToken) return 'session token';
      payloadHash = 'UNSIGNED-PAYLOAD';
      canonicalUrl = new URL(url.toString());
      canonicalUrl.searchParams.delete('X-Amz-Signature');
    } else if (auth?.startsWith('AWS4-HMAC-SHA256 ')) {
      const fields = Object.fromEntries(auth.slice('AWS4-HMAC-SHA256 '.length).split(',').map(part => {
        const eq = part.trim().indexOf('=');
        return [part.trim().slice(0, eq), part.trim().slice(eq + 1)];
      }));
      const credential = fields.Credential ?? '';
      const slash = credential.indexOf('/');
      if (credential.slice(0, slash) !== cred.accessKeyId) return 'access key';
      scopeText = credential.slice(slash + 1);
      stamp = request.headers.get('x-amz-date') ?? '';
      signedNames = (fields.SignedHeaders ?? '').split(';');
      signature = fields.Signature ?? '';
      payloadHash = request.headers.get('x-amz-content-sha256') ?? '';
      if ((request.headers.get('x-amz-security-token') ?? null) !== cred.sessionToken) return 'session token';
    } else {
      return 'missing signature';
    }
    for (const name of signedNames) {
      headers[name] = name === 'host' ? url.host : request.headers.get(name) ?? '';
    }
    if (!signedNames.includes('host')) return 'host not signed';
    const [date8, region, service, terminator] = scopeText.split('/');
    if (!date8 || !region || !service || terminator !== 'aws4_request' || !stamp.startsWith(date8)) return 'scope';
    const canonical = canonicalRequest(request.method === 'HEAD' ? 'GET' : request.method, canonicalUrl, headers, signedNames, payloadHash);
    const stringToSign = `AWS4-HMAC-SHA256\n${stamp}\n${scopeText}\n${await sha256Hex(canonical)}`;
    const key = await signingKey(cred.secretAccessKey, date8, region, service);
    return hex(await hmacSha256(key, stringToSign)) === signature ? null : 'signature mismatch';
  }

  async handle(request: Request): Promise<Response> {
    this.requests.push(request);
    const url = new URL(request.url);
    const reason = await this.verify(request, url);
    if (reason !== null) return xml(reason === 'missing signature' ? 'AccessDenied' : 'SignatureDoesNotMatch', 403);
    if (request.method !== 'GET' && request.method !== 'HEAD') return xml('MethodNotAllowed', 405);

    const path = decodeURIComponent(url.pathname);
    let bucket: string | null = null;
    let key = '';
    for (const b of this.buckets) {
      if (url.host.startsWith(b + '.')) {
        bucket = b;
        key = path.slice(1);
        break;
      }
    }
    if (bucket === null) {
      const rest = path.slice(1);
      const slash = rest.indexOf('/');
      bucket = slash < 0 ? rest : rest.slice(0, slash);
      key = slash < 0 ? '' : rest.slice(slash + 1);
    }
    const object = this.objects.get(`${bucket}/${key}`);
    if (!object) return xml('NoSuchKey', 404);

    const headers = new Headers({
      'content-type': object.contentType,
      etag: object.etag,
      'accept-ranges': 'bytes',
      'last-modified': 'Tue, 14 Nov 2023 22:13:20 GMT',
    });
    if (request.headers.get('if-none-match') === object.etag) return new Response(null, { status: 304, headers });

    const total = object.body.length;
    let status = 200;
    let body = object.body;
    const range = request.headers.get('range');
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (m && (m[1] !== '' || m[2] !== '')) {
        let start: number;
        let end: number;
        if (m[1] === '') {
          start = Math.max(0, total - Number(m[2]));
          end = total - 1;
        } else {
          start = Number(m[1]);
          end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
        }
        if (start >= total || start > end) {
          return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } });
        }
        status = 206;
        body = object.body.slice(start, end + 1);
        headers.set('content-range', `bytes ${start}-${end}/${total}`);
      }
    }
    headers.set('content-length', String(body.length));
    return new Response(request.method === 'HEAD' ? null : (body as Uint8Array<ArrayBuffer>), { status, headers });
  }
}
