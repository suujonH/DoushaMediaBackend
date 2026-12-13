import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/http/router.ts';

const build = (...routes: [string | string[], string, string][]) => {
  const r = new Router<string>();
  for (const [m, p, h] of routes) r.add(m, p, h);
  return r;
};

test('literals are case-insensitive, params keep case', () => {
  const r = build(['GET', '/report/v1/jobs/{jobId}', 'job']);
  const m = r.match('GET', '/Report/V1/JOBS/AbC-1');
  assert.equal(m?.handler, 'job');
  assert.deepEqual(m?.params, { jobId: 'AbC-1' });
});

test('params are decoded; invalid escapes stay raw', () => {
  const r = build(['GET', '/a/{x}', 'a']);
  assert.equal(r.match('GET', '/a/%E4%B8%AD%20b')?.params.x, '中 b');
  assert.equal(r.match('GET', '/a/%E4%B8')?.params.x, '%E4%B8');
});

test('trailing slash tolerated, root, method mismatch', () => {
  const r = build(['GET', '/', 'root'], ['GET', '/x', 'x']);
  assert.equal(r.match('GET', '/')?.handler, 'root');
  assert.equal(r.match('GET', '/x/')?.handler, 'x');
  assert.equal(r.match('POST', '/x'), null);
  assert.equal(r.match('GET', '/y'), null);
  assert.equal(r.match('GET', '/x/y'), null);
});

test('int and long constraints', () => {
  const r = build(['GET', '/i/{n:int}', 'int'], ['GET', '/i/{s}', 'str'], ['GET', '/l/{n:long}', 'long']);
  assert.equal(r.match('GET', '/i/-12')?.handler, 'int');
  assert.equal(r.match('GET', '/i/abc')?.handler, 'str');
  assert.equal(r.match('GET', '/l/12x'), null);
  assert.equal(r.match('GET', '/l/9999999999')?.params.n, '9999999999');
});

test('mixed segments from the C# routes', () => {
  const r = build(
    ['GET', '/Audio/{itemId}/stream.{container}', 'audio'],
    ['GET', '/Videos/{itemId}/hls/a/{track:int}.m3u8', 'hlsA'],
    ['GET', '/Videos/{itemId}/hls/v/{renditionId}.m3u8', 'hlsV'],
    ['GET', '/Videos/{itemId}/{sourceId}/Subtitles/{index:int}/Stream.{format}', 'sub'],
    ['GET', '/Videos/{itemId}/{sourceId}/Subtitles/{index:int}/{startTicks:long}/Stream.{format}', 'subStart'],
    ['GET', '/Videos/{itemId}/master.m3u8', 'master'],
  );
  assert.deepEqual(r.match('GET', '/audio/AB/stream.mp3')?.params, { itemId: 'AB', container: 'mp3' });
  assert.deepEqual(r.match('GET', '/videos/V1/hls/a/3.m3u8')?.params, { itemId: 'V1', track: '3' });
  assert.equal(r.match('GET', '/videos/V1/hls/a/x.m3u8'), null);
  assert.deepEqual(r.match('GET', '/videos/V1/hls/v/720p.m3u8')?.params, { itemId: 'V1', renditionId: '720p' });
  assert.deepEqual(r.match('GET', '/Videos/V1/S1/Subtitles/2/Stream.vtt')?.params, { itemId: 'V1', sourceId: 'S1', index: '2', format: 'vtt' });
  const s = r.match('GET', '/Videos/V1/S1/Subtitles/2/0/Stream.srt');
  assert.equal(s?.handler, 'subStart');
  assert.deepEqual(s?.params, { itemId: 'V1', sourceId: 'S1', index: '2', startTicks: '0', format: 'srt' });
  // literal 'master.m3u8' beats the two-placeholder shapes
  assert.equal(r.match('GET', '/Videos/V1/master.m3u8')?.handler, 'master');
});

test('catch-all matches slashes and empty remainder', () => {
  const r = build(['GET', '/media/{storageId}/{*key}', 'media'], ['GET', '/web/{*path}', 'web']);
  assert.deepEqual(r.match('GET', '/media/S1/a/b%20c/d.mp4')?.params, { storageId: 'S1', key: 'a/b c/d.mp4' });
  assert.deepEqual(r.match('GET', '/media/S1')?.params, { storageId: 'S1', key: '' });
  assert.deepEqual(r.match('GET', '/web')?.params, { path: '' });
  assert.deepEqual(r.match('GET', '/web/')?.params, { path: '' });
  assert.deepEqual(r.match('GET', '/WEB/Assets/App.JS')?.params, { path: 'Assets/App.JS' });
});

test('priority: literal > mixed > constrained > param > catch-all, regardless of registration order', () => {
  const r = build(
    ['GET', '/p/{*rest}', 'catch'],
    ['GET', '/p/{x}', 'param'],
    ['GET', '/p/{n:int}', 'constrained'],
    ['GET', '/p/f{x}', 'mixed'],
    ['GET', '/p/special', 'literal'],
  );
  assert.equal(r.match('GET', '/p/special')?.handler, 'literal');
  assert.equal(r.match('GET', '/p/foo')?.handler, 'mixed');
  assert.equal(r.match('GET', '/p/12')?.handler, 'constrained');
  assert.equal(r.match('GET', '/p/zzz')?.handler, 'param');
  assert.equal(r.match('GET', '/p/a/b')?.handler, 'catch');
});

test('priority is decided segment by segment from the left', () => {
  const r = build(['GET', '/{a}/lit', 'paramFirst'], ['GET', '/lit/{b}', 'litFirst']);
  assert.equal(r.match('GET', '/lit/lit')?.handler, 'litFirst');
  assert.equal(r.match('GET', '/zz/lit')?.handler, 'paramFirst');
});

test('HEAD falls back to GET; explicit HEAD wins; method arrays', () => {
  const r = build(['GET', '/v', 'get'], [['GET', 'HEAD'], '/w', 'getHead'], ['HEAD', '/w', 'head'], [['PUT', 'post'], '/m', 'multi']);
  assert.equal(r.match('HEAD', '/v')?.handler, 'get');
  assert.equal(r.match('HEAD', '/w')?.handler, 'getHead'); // earlier registration, both explicit
  assert.equal(r.match('GET', '/w')?.handler, 'getHead');
  assert.equal(r.match('POST', '/m')?.handler, 'multi');
  assert.equal(r.match('put', '/m')?.handler, 'multi');
});

test('explicit HEAD beats implicit GET fallback at equal rank', () => {
  const r = build(['GET', '/h', 'get'], ['HEAD', '/h', 'head']);
  assert.equal(r.match('HEAD', '/h')?.handler, 'head');
});

test('regex metacharacters in literals are escaped', () => {
  const r = build(['GET', '/a.b/{x}.c+d', 'x']);
  assert.equal(r.match('GET', '/aXb/1.c+d'), null);
  assert.equal(r.match('GET', '/a.b/1.c+d')?.params.x, '1');
});

test('invalid templates throw', () => {
  const r = new Router<string>();
  assert.throws(() => r.add('GET', 'x', 'h'));
  assert.throws(() => r.add('GET', '/{*a}/b', 'h'));
  assert.throws(() => r.add('GET', '/{a:guid}', 'h'));
});
