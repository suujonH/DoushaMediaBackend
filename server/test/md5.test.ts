import assert from 'node:assert/strict';
import { test } from 'node:test';
import { md5 } from '../src/util/md5.ts';
import { forName } from '../src/jellyfin/ids.ts';

const hexOf = (text: string): string =>
  [...md5(new TextEncoder().encode(text))].map(b => b.toString(16).padStart(2, '0')).join('');

test('md5 matches the RFC 1321 test vectors', () => {
  assert.equal(hexOf(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(hexOf('a'), '0cc175b9c0f1b6a831c399e269772661');
  assert.equal(hexOf('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(hexOf('message digest'), 'f96b697d7cb7938d525a2f31aaf161d0');
  assert.equal(hexOf('abcdefghijklmnopqrstuvwxyz'), 'c3fcd3d76192e4007dfb496cca67e13b');
  assert.equal(hexOf('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'), 'd174ab98d277d9f5a5611c2c9f419d9f');
  assert.equal(hexOf('12345678901234567890123456789012345678901234567890123456789012345678901234567890'), '57edf4a22be3c955ac49da2e2107b67a');
});

test('forName is a .NET Guid("N") of the md5 bytes (mixed endian), case-insensitive on the name', () => {
  // md5("abc") = 90 01 50 98 3c d2 4f b0 d6 96 3f 7d 28 e1 7f 72 -> Guid fields are byte-swapped
  const id = forName('genre', 'Action');
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(id, forName('genre', 'ACTION'));
  assert.notEqual(id, forName('studio', 'Action'));
  const raw = md5(new TextEncoder().encode('genre:action'));
  const h = (i: number): string => raw[i]!.toString(16).padStart(2, '0');
  assert.equal(id.slice(0, 8), h(3) + h(2) + h(1) + h(0));
  assert.equal(id.slice(8, 12), h(5) + h(4));
  assert.equal(id.slice(12, 16), h(7) + h(6));
  assert.equal(id.slice(16), [8, 9, 10, 11, 12, 13, 14, 15].map(h).join(''));
});
