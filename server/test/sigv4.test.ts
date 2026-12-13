import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_SHA256, UNSIGNED_PAYLOAD, amzDate, canonicalRequest, presign, signHeaders, signingKey, uriEncode,
  type AwsCredentials,
} from '../src/storage/sigv4.ts';

const creds: AwsCredentials = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  sessionToken: null,
};
const now = new Date(Date.UTC(2013, 4, 24));
const host = 'examplebucket.s3.amazonaws.com';
const hex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));

const sigA = 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404';

test('vector A: presigned GET', async () => {
  const url = new URL(`https://${host}/test.txt`);
  const out = await presign({ method: 'GET', url, region: 'us-east-1', service: 's3' }, creds, 86400, now);
  assert.equal(out,
    `https://${host}/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=${sigA}`);
});

test('vector A: canonical request hash', async () => {
  const url = new URL(`https://${host}/test.txt`);
  const p = url.searchParams;
  p.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  p.set('X-Amz-Credential', 'AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request');
  p.set('X-Amz-Date', '20130524T000000Z');
  p.set('X-Amz-Expires', '86400');
  p.set('X-Amz-SignedHeaders', 'host');
  const c = canonicalRequest('GET', url, { host }, ['host'], UNSIGNED_PAYLOAD);
  assert.equal(c.split('\n')[3], `host:${host}`);
  assert.equal(await sha(c), '3bfa292879f6447bbcda7001decf97f4a54dc650c8942174ae0a9121cf58ad04');
});

test('vector B: header-signed GET with range', async () => {
  const url = new URL(`https://${host}/test.txt`);
  const target = { method: 'GET', url, region: 'us-east-1', service: 's3' };
  const out = await signHeaders(target, creds, { range: 'bytes=0-9' }, EMPTY_SHA256, now);
  assert.equal(out['authorization'],
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.equal(out['host'], undefined);
  assert.equal(out['x-amz-date'], '20130524T000000Z');
  const c = canonicalRequest('GET', url, { host, range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY_SHA256, 'x-amz-date': '20130524T000000Z' },
    ['host', 'range', 'x-amz-content-sha256', 'x-amz-date'], EMPTY_SHA256);
  assert.equal(await sha(c), '7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972');
});

test('vector C: header-signed PUT with special key', async () => {
  const url = new URL(`https://${host}/${uriEncode('test$file.text', false)}`);
  assert.equal(url.pathname, '/test%24file.text');
  const payload = await sha('Welcome to Amazon S3.');
  assert.equal(payload, '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072');
  const out = await signHeaders({ method: 'PUT', url, region: 'us-east-1', service: 's3' }, creds,
    { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' }, payload, now);
  const auth = out['authorization']!;
  assert.match(auth, /SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class,/);
  assert.ok(auth.endsWith('Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd'));
});

test('vector D: signing key', async () => {
  const key = await signingKey('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', '20120215', 'us-east-1', 'iam');
  assert.equal(hex(key), 'f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d');
});

test('uriEncode and amzDate', () => {
  assert.equal(uriEncode('a b/c~d*e', false), 'a%20b/c~d%2Ae');
  assert.equal(uriEncode('a/b', true), 'a%2Fb');
  assert.equal(uriEncode('中', false), '%E4%B8%AD');
  assert.equal(amzDate(now), '20130524T000000Z');
});

test('presign with session token and expiry clamp', async () => {
  const target = { method: 'GET', url: new URL(`https://${host}/test.txt`), region: 'us-east-1', service: 's3' };
  const out = await presign(target, { ...creds, sessionToken: 'tok/+=' }, 86400, now);
  assert.ok(out.includes('X-Amz-Security-Token=tok%2F%2B%3D'));
  assert.ok(!out.includes(sigA));
  const clamped = await presign(target, creds, 10_000_000, now);
  assert.ok(clamped.includes('X-Amz-Expires=604800'));
  assert.ok((await presign(target, creds, 0, now)).includes('X-Amz-Expires=1&'));
});
