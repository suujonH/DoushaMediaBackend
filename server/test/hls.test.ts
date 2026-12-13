import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AudioTrack, VideoRendition } from '../src/catalog/models.ts';
import { VideoCodecs, buildMaster, combine, languageName, rewriteMedia, selectRenditions } from '../src/playback/hls.ts';

const v = (id: string, codec: string, height: number, bitRate: number, frameRate = 24): VideoRendition => ({
  renditionId: id, codec, codecs: codec === 'h265' ? 'hvc1.2.4.L120.90' : 'avc1.640028', width: height * 16 / 9, height,
  frameRate, bitRate, peakBitRate: bitRate, key: `k/${id}.mp4`, playlistKey: `k/${id}.m3u8`,
});
const a = (i: number, o: Partial<AudioTrack> = {}): AudioTrack => ({
  trackIndex: i, codec: 'aac', codecs: 'mp4a.40.2', channels: 2, bitRate: 128000, language: null, title: null,
  isDefault: false, key: `k/a${i}.mp4`, playlistKey: `k/a${i}.m3u8`, ...o,
});

test('combine resolves relative keys', () => {
  assert.equal(combine('media/x/video/', 'a.mp4'), 'media/x/video/a.mp4');
  assert.equal(combine('media/x/video/', '../subs/0.vtt'), 'media/x/subs/0.vtt');
  assert.equal(combine('media/x/', '/abs/y'), 'abs/y');
  assert.equal(combine('', '../a'), 'a');
});

for (const [client, expected] of [['hevc,h264', 'h265'], ['h264', 'h264'], [null, 'h264'], ['vp9', 'h264']] as const) {
  test(`chooses codec by client support: ${client}`, () => {
    assert.equal(VideoCodecs.choose(['h265', 'h264'], VideoCodecs.parse(client)), expected);
  });
}

test('codec name mapping', () => {
  assert.equal(VideoCodecs.fromClientName(' HEVC '), 'h265');
  assert.equal(VideoCodecs.fromClientName('avc1'), 'h264');
  assert.equal(VideoCodecs.fromClientName('vp9'), null);
  assert.equal(VideoCodecs.toClientName('h265'), 'hevc');
  assert.equal(VideoCodecs.parse(''), null);
  assert.equal(VideoCodecs.choose(['vp9'], new Set(['h264'])), 'vp9');
});

test('selectRenditions limits by bit rate and sorts', () => {
  const all = [v('a', 'h264', 480, 1000), v('b', 'h264', 1080, 5000), v('c', 'h265', 1080, 3000), v('d', 'h264', 720, 2500)];
  assert.deepEqual(selectRenditions(all, null, null).map(r => r.renditionId), ['b', 'd', 'a']);
  assert.deepEqual(selectRenditions(all, new Set(['h265']), null).map(r => r.renditionId), ['c']);
  assert.deepEqual(selectRenditions(all, null, 3000).map(r => r.renditionId), ['d', 'a']);
  assert.deepEqual(selectRenditions(all, null, 3000, 600).map(r => r.renditionId), ['a']);
  assert.deepEqual(selectRenditions(all, null, 10).map(r => r.renditionId), ['a']);
});

test('buildMaster with audio group', () => {
  const text = buildMaster([v('a', 'h264', 1080, 4000000, 23.976)], [a(0, { language: 'jpn' }), a(1, { title: 'Com"m', isDefault: true })], null,
    r => `u/${r.renditionId}`, t => `u/a${t.trackIndex}`);
  const lines = text.split('\n');
  assert.equal(lines[0], '#EXTM3U');
  assert.ok(lines.includes('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Com\'m",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="u/a1"'));
  assert.ok(text.includes('LANGUAGE="jpn",DEFAULT=NO'));
  assert.ok(text.includes('BANDWIDTH=4128000,AVERAGE-BANDWIDTH=4128000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=23.976,AUDIO="audio"\nu/a\n'));
});

test('buildMaster selected track and frame rate format', () => {
  const text = buildMaster([v('a', 'h264', 720, 1000, 25)], [a(0), a(1)], 1, r => r.renditionId, t => `a${t.trackIndex}`);
  assert.ok(text.includes('NAME="Audio 2",DEFAULT=YES'));
  assert.ok(text.includes('NAME="Audio 1",DEFAULT=NO'));
  assert.ok(text.includes('FRAME-RATE=25,'));
});

test('buildMaster audio only puts selected first', () => {
  const text = buildMaster([], [a(0), a(1, { bitRate: 64000 })], 1, r => r.renditionId, t => `a${t.trackIndex}`);
  assert.equal(text.split('\n').slice(3).join('\n'), '#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"\na1\n#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"\na0\n');
});

test('rewriteMedia makes URIs absolute', () => {
  const src = '#EXTM3U\r\n#EXT-X-MAP:URI="init%20x.mp4",BYTERANGE="800@0"\r\n#EXTINF:6,\r\nseg1.m4s?x=1\r\n\r\nhttps://cdn/other.m4s\r\n../subs/s.vtt\r\n';
  const out = rewriteMedia(src, 'media/x/video/p.m3u8', k => `https://h/${k}`);
  assert.equal(out, '#EXTM3U\n#EXT-X-MAP:URI="https://h/media/x/video/init x.mp4",BYTERANGE="800@0"\n#EXTINF:6,\nhttps://h/media/x/video/seg1.m4s\nhttps://cdn/other.m4s\nhttps://h/media/x/subs/s.vtt\n');
});

test('languageName', () => {
  assert.equal(languageName(null), null);
  assert.equal(languageName(''), null);
  assert.equal(languageName('eng'), 'English');
  assert.equal(languageName('jpn'), languageName('ja'));
  assert.equal(languageName('!!'), '!!');
});
