import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createZip, readZip } from '../scripts/zip.ts';

const enc = new TextEncoder();

test('zip round trip with UTF-8 names and empty entry', () => {
  const big = new Uint8Array(100_000).map((_, i) => i % 251);
  const entries = [
    { name: 'worker.js', data: enc.encode('export default {};\n'.repeat(50)) },
    { name: 'manifest.json', data: enc.encode('{"version":"0.6.0"}') },
    { name: '中文/文件.bin', data: big },
    { name: 'empty.txt', data: new Uint8Array(0) },
  ];
  const back = readZip(createZip(entries));
  assert.equal(back.length, entries.length);
  for (let i = 0; i < entries.length; i++) {
    assert.equal(back[i]!.name, entries[i]!.name);
    assert.deepEqual(back[i]!.data, entries[i]!.data);
  }
});

test('zip output is reproducible', () => {
  const entries = [{ name: 'a.txt', data: enc.encode('hello') }];
  assert.deepEqual(createZip(entries), createZip(entries));
});

test('zip headers have expected signatures', () => {
  const zip = createZip([{ name: 'a.txt', data: enc.encode('hello') }]);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint32(zip.length - 22, true), 0x06054b50);
  assert.equal(view.getUint16(zip.length - 22 + 10, true), 1);
});

test('readZip rejects garbage', () => {
  assert.throws(() => readZip(enc.encode('not a zip file at all, definitely')));
});
