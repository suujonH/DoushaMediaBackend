import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequest, HttpError } from '../src/http/errors.ts';
import { stmt } from '../src/db/db.ts';
import {
  base64, base64Url, constantTimeEqual, fromBase64, hex, hmacSha256, pbkdf2Sha256, randomToken, randomUuidN, sha256Bytes, sha256Hex,
} from '../src/util/crypto.ts';
import { stringifyOmitNull } from '../src/util/json.ts';

test('sha256 / hmac / pbkdf2 known vectors', async () => {
  assert.equal(await sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(hex(await sha256Bytes('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(hex(await hmacSha256('key', 'The quick brown fox jumps over the lazy dog')),
    'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  // RFC 7914 PBKDF2-HMAC-SHA256 vector: P="passwd", S="salt", c=1, dkLen=64 (first 32 bytes checked)
  const dk = await pbkdf2Sha256('passwd', new TextEncoder().encode('salt'), 1, 32);
  assert.equal(hex(dk), '55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc');
});

test('base64 round trip and url variant', () => {
  const bytes = new Uint8Array([0xfb, 0xff, 0xfe, 0x00, 0x01]);
  assert.equal(base64(bytes), '+//+AAE=');
  assert.deepEqual(fromBase64('+//+AAE='), bytes);
  assert.equal(base64Url(bytes), '-__-AAE');
  assert.throws(() => fromBase64('***'), Error);
});

test('random helpers', () => {
  assert.match(randomToken(), /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(randomToken(), randomToken());
  assert.match(randomUuidN(), /^[0-9a-f]{32}$/);
});

test('constantTimeEqual', () => {
  assert.equal(constantTimeEqual('abc', 'abc'), true);
  assert.equal(constantTimeEqual('abc', 'abd'), false);
  assert.equal(constantTimeEqual('abc', 'abcd'), false);
  assert.equal(constantTimeEqual('中', '中'), true);
});

test('stringifyOmitNull', () => {
  assert.equal(stringifyOmitNull({ a: 1, b: null, c: undefined, d: [null, 1], e: { f: null, g: 2 } }), '{"a":1,"d":[null,1],"e":{"g":2}}');
  assert.equal(stringifyOmitNull(null), 'null');
});

test('HttpError', () => {
  const e = new HttpError(409, '冲突', { holder: 'x' });
  assert.equal(e.status, 409);
  assert.deepEqual(e.body, { holder: 'x' });
  const b = new BadRequest('坏');
  assert.equal(b.status, 400);
  assert.deepEqual(b.body, { error: '坏' });
  assert.equal(b.name, 'BadRequest');
  assert.ok(b instanceof HttpError);
});

test('stmt helper', () => {
  assert.deepEqual(stmt('SELECT ?', 1), { sql: 'SELECT ?', params: [1] });
});
