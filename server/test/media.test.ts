import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DB_KINDS } from './support/deps.ts';
import { n, setupJellyfinApp } from './support/jellyfinApp.ts';
import type { AppOptions } from './support/jellyfinApp.ts';

const M3U8 = 'application/vnd.apple.mpegurl';
const PLAYLIST = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST\n';

// The movie gets a second, image based (pgs) subtitle next to the text (webvtt) one.
const withPgs: AppOptions['rows'] = rows => {
  const output = rows.TranscodeOutput.find(r => r.Id === 'o-movie')!;
  const manifest = JSON.parse(output.Manifest as string);
  manifest.subtitles.push({ trackIndex: 1, format: 'pgs', language: 'jpn', title: null, isDefault: false, isForced: false, key: 's/1.sup' });
  output.Manifest = JSON.stringify(manifest);
};

for (const kind of DB_KINDS) {
  describe(`jellyfin media routes (${kind})`, () => {
    test('PlaybackInfo uses the DeviceProfile codecs and selected audio', async () => {
      const { send, get, ids, token } = await setupJellyfinApp(kind);
      const profile = { DeviceProfile: { TranscodingProfiles: [{ Type: 'Video', Protocol: 'hls', Container: 'mp4', VideoCodec: 'hevc,h264' }] }, AudioStreamIndex: 2 };
      const res = await send('POST', `/Items/${n(ids.movie!)}/PlaybackInfo?UserId=${'0'.repeat(32)}`, token, profile);
      assert.equal(res.status, 200);
      const info = await res.json() as any;
      const source = info.MediaSources[0];
      assert.equal(info.MediaSources.length, 1);
      assert.equal(typeof info.PlaySessionId, 'string');
      assert.equal(source.SupportsDirectPlay, false);
      assert.equal(source.SupportsTranscoding, true);
      assert.equal(source.TranscodingSubProtocol, 'hls');
      assert.equal(source.DefaultAudioStreamIndex, 2);
      const url = source.TranscodingUrl as string;
      assert.ok(url.startsWith(`/videos/${n(ids.movie!)}/master.m3u8?`), url);
      assert.ok(url.includes('VideoCodec=hevc,h264'), url);
      assert.ok(url.includes('AudioStreamIndex=2'), url);
      assert.ok(url.includes(`ApiKey=${token}`), url);
      assert.equal(source.MediaStreams[0].Codec, 'hevc');
      assert.equal(source.MediaStreams.at(-1).DeliveryMethod, 'External');

      // A client without HEVC gets H.264; GET works too and reads the query.
      const h264 = await (await send('POST', `/Items/${n(ids.movie!)}/PlaybackInfo`, token, { deviceprofile: { transcodingprofiles: [{ type: 'video', protocol: 'HLS', videocodec: 'h264' }] } })).json() as any;
      assert.ok(h264.MediaSources[0].TranscodingUrl.includes('VideoCodec=h264'));
      assert.equal(h264.MediaSources[0].MediaStreams[0].Codec, 'h264');
      const viaGet = await (await get(`/Items/${n(ids.movie!)}/PlaybackInfo?MaxStreamingBitrate=1000&SubtitleStreamIndex=-1`)).json() as any;
      assert.ok(viaGet.MediaSources[0].TranscodingUrl.includes('MaxStreamingBitrate=1000'));
      assert.equal(viaGet.MediaSources[0].DefaultSubtitleStreamIndex, -1);

      // The URL handed out plays with the ApiKey alone.
      const master = await send('GET', url, null);
      assert.equal(master.status, 200);

      // Empty or broken bodies count as empty; audio items use /audio; items without media are 404.
      const plain = await send('POST', `/Items/${n(ids.song!)}/PlaybackInfo`, token);
      assert.equal(plain.status, 200);
      assert.ok(((await plain.json()) as any).MediaSources[0].TranscodingUrl.startsWith(`/audio/${n(ids.song!)}/master.m3u8`));
      assert.equal((await send('POST', `/Items/${n(ids.show!)}/PlaybackInfo`, token, {})).status, 404);
      assert.equal((await send('POST', `/Items/${n(ids.movie!)}/PlaybackInfo`, null, {})).status, 401);
    });

    test('master playlist prefers HEVC, falls back to H.264 and honours the bit rate cap', async () => {
      const { get, ids, token } = await setupJellyfinApp(kind);
      const text = async (query: string, path = `/Videos/${n(ids.movie!)}/master.m3u8`): Promise<string> => {
        const res = await get(`${path}?${query}`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), M3U8);
        assert.equal(res.headers.get('cache-control'), 'no-cache');
        return res.text();
      };
      const hevc = await text('VideoCodec=hevc,h264');
      assert.ok(hevc.includes('hvc1.2.4.L120.90'));
      assert.ok(!hevc.includes('avc1'));
      assert.ok(hevc.includes('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio"'));
      assert.ok(hevc.includes(`hls/v/hevc.m3u8?ApiKey=${token}`));
      assert.ok(hevc.includes(`hls/a/0.m3u8?ApiKey=${token}`));
      const avc = await text('VideoCodec=h264');
      assert.ok(!avc.includes('hvc1'));
      assert.ok(avc.includes('RESOLUTION=1920x1080'));
      assert.ok(avc.includes('hls/v/1080.m3u8'));
      assert.ok(!(await text('')).includes('hvc1'));
      const capped = await text('VideoCodec=h264&MaxStreamingBitrate=1000');
      assert.ok(capped.includes('RESOLUTION=1920x1080')); // nothing fits: the lowest rendition
      // main.m3u8 and the /Audio root are aliases
      assert.equal(await text('VideoCodec=h264', `/videos/${n(ids.movie!)}/main.m3u8`), avc);
      const audio = await text('', `/Audio/${n(ids.song!)}/master.m3u8`);
      assert.ok(audio.includes('CODECS="mp4a.40.2"'));
      assert.ok(audio.includes('hls/a/0.m3u8'));
      assert.equal((await get(`/Videos/${n(ids.show!)}/master.m3u8`)).status, 404);
      assert.equal((await get(`/Videos/${n(ids.movie!)}/master.m3u8`, null)).status, 401);
    });

    test('media playlists are rewritten to presigned files (Hmac)', async () => {
      const { get, ids, s3, deps } = await setupJellyfinApp(kind);
      s3.put('media', 'v/1080.m3u8', PLAYLIST, M3U8);
      s3.put('media', 'v/seg0.ts', 'segment-0', 'video/mp2t');
      s3.put('media', 'a/0.m3u8', PLAYLIST, M3U8);
      const res = await get(`/Videos/${n(ids.movie!)}/hls/v/1080.m3u8`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), M3U8);
      assert.equal(res.headers.get('cache-control'), 'private, max-age=600');
      const lines = (await res.text()).split('\n').filter(l => !l.startsWith('#') && l !== '');
      assert.equal(lines.length, 2);
      assert.ok(lines[0]!.startsWith('http://s3.test/media/v/seg0.ts?'), lines[0]);
      assert.ok(lines[0]!.includes('X-Amz-Signature='));
      assert.equal(await (await deps.fetch(new Request(lines[0]!))).text(), 'segment-0');

      const audio = await get(`/Audio/${n(ids.movie!)}/hls/a/0.m3u8`);
      assert.equal(audio.status, 200);
      assert.ok((await audio.text()).includes('http://s3.test/media/a/seg0.ts?'));

      assert.equal((await get(`/Videos/${n(ids.movie!)}/hls/v/nope.m3u8`)).status, 404);
      assert.equal((await get(`/Videos/${n(ids.movie!)}/hls/a/9.m3u8`)).status, 404);
      assert.equal((await get(`/Videos/${n(ids.movie!)}/hls/v/hevc.m3u8`)).status, 404); // playlist missing in storage
      assert.equal((await get(`/Videos/${n(ids.show!)}/hls/v/1080.m3u8`)).status, 404);
    });

    test('media playlists point at the proxy when delivery is Proxy', async () => {
      const { get, ids, s3, deps, router } = await setupJellyfinApp(kind, { storage: { delivery: 'Proxy' } });
      s3.put('media', 'v/1080.m3u8', PLAYLIST, M3U8);
      s3.put('media', 'v/seg0.ts', 'segment-0', 'video/mp2t');
      const body = await (await get(`/Videos/${n(ids.movie!)}/hls/v/1080.m3u8`)).text();
      const url = body.split('\n').find(l => l.includes('seg0.ts'))!;
      assert.ok(url.startsWith('http://test.local/media/st-1/v/seg0.ts?e='), url);
      // the proxy route (registered by the storage module) accepts exactly this URL
      const { dispatch } = await import('../src/http/context.ts');
      const { registerMediaRoutes } = await import('../src/storage/routes.ts');
      registerMediaRoutes(router);
      const served = await dispatch(router, deps, new Request(url));
      assert.equal(served?.status, 200);
      assert.equal(await served?.text(), 'segment-0');
    });

    test('missing credentials surface as 503', async () => {
      const { get, ids, s3 } = await setupJellyfinApp(kind, { noSecret: true });
      s3.put('media', 'v/1080.m3u8', PLAYLIST, M3U8);
      const res = await get(`/Videos/${n(ids.movie!)}/hls/v/1080.m3u8`);
      assert.equal(res.status, 503);
      assert.match(((await res.json()) as any).error, /凭据/);
    });

    test('progressive audio redirects (Hmac) or streams with ranges (Proxy)', async () => {
      const hmac = await setupJellyfinApp(kind);
      hmac.s3.put('media', 'a/0.m4a', '0123456789', 'audio/mp4');
      for (const path of ['universal', 'stream', 'stream.m4a']) {
        const res = await hmac.get(`/Audio/${n(hmac.ids.song!)}/${path}`);
        assert.equal(res.status, 302, path);
        const location = res.headers.get('location')!;
        assert.ok(location.startsWith('http://s3.test/media/a/0.m4a?'), location);
        assert.equal(await (await hmac.deps.fetch(new Request(location))).text(), '0123456789');
      }
      assert.equal((await hmac.get(`/Audio/${n(hmac.ids.show!)}/universal`)).status, 404);
      assert.equal((await hmac.get(`/Audio/${n(hmac.ids.song!)}/universal`, null)).status, 401);

      const proxy = await setupJellyfinApp(kind, { storage: { delivery: 'Proxy' } });
      proxy.s3.put('media', 'a/0.m4a', '0123456789', 'audio/mp4');
      const full = await proxy.get(`/Audio/${n(proxy.ids.song!)}/stream`);
      assert.equal(full.status, 200);
      assert.equal(full.headers.get('content-type'), 'audio/mp4');
      assert.equal(await full.text(), '0123456789');
      const part = await proxy.get(`/Audio/${n(proxy.ids.song!)}/stream`, proxy.token, { range: 'bytes=2-4' });
      assert.equal(part.status, 206);
      assert.equal(await part.text(), '234');
    });

    test('subtitles: text is proxied as WebVTT, image subtitles are delivered per storage mode', async () => {
      const { get, ids, s3, deps } = await setupJellyfinApp(kind, { rows: withPgs });
      s3.put('media', 's/0.vtt', 'WEBVTT\n\n00:00.000 --> 00:01.000\nhi\n', 'text/vtt');
      s3.put('media', 's/1.sup', 'PGSDATA', 'application/octet-stream');
      const id = n(ids.movie!);
      // stream indexes: 0 video, 1-2 audio, 3 webvtt, 4 pgs
      for (const path of [`/Videos/${id}/${id}/Subtitles/3/Stream.vtt`, `/Videos/${id}/${id}/Subtitles/3/0/Stream.vtt`]) {
        const res = await get(path);
        assert.equal(res.status, 200, path);
        assert.equal(res.headers.get('content-type'), 'text/vtt; charset=utf-8');
        assert.ok((await res.text()).startsWith('WEBVTT'));
      }
      const pgs = await get(`/Videos/${id}/${id}/Subtitles/4/Stream.sup`);
      assert.equal(pgs.status, 302);
      assert.equal(await (await deps.fetch(new Request(pgs.headers.get('location')!))).text(), 'PGSDATA');
      assert.equal((await get(`/Videos/${id}/${id}/Subtitles/5/Stream.vtt`)).status, 404);
      assert.equal((await get(`/Videos/${id}/${id}/Subtitles/1/Stream.vtt`)).status, 404); // an audio stream
      assert.equal((await get(`/Videos/${id}/${id}/Subtitles/3/Stream.vtt`, null)).status, 401);

      const proxy = await setupJellyfinApp(kind, { rows: withPgs, storage: { delivery: 'Proxy' } });
      proxy.s3.put('media', 's/1.sup', 'PGSDATA', 'application/octet-stream');
      const body = await proxy.get(`/Videos/${id}/${id}/Subtitles/4/Stream.sup`);
      assert.equal(body.status, 200);
      assert.equal(await body.text(), 'PGSDATA');
      // text subtitle missing in storage
      assert.equal((await proxy.get(`/Videos/${id}/${id}/Subtitles/3/Stream.vtt`)).status, 404);
    });

    test('images: redirect to the 1280 object, no auth needed', async () => {
      const { call, send, ids, s3, deps } = await setupJellyfinApp(kind);
      const id = n(ids.movie!);
      s3.put('media', `images/${ids.shaPoster}/1280`, 'poster-small', 'image/jpeg');
      s3.put('media', `images/${ids.shaPoster}/2560`, 'poster-large', 'image/jpeg');
      s3.put('media', `images/${ids.shaBackdrop}/1280`, 'backdrop', 'image/webp');

      const primary = await send('GET', `/Items/${id}/Images/Primary?tag=${ids.shaPoster}&maxWidth=300`, null);
      assert.equal(primary.status, 302);
      const location = primary.headers.get('location')!;
      assert.ok(location.startsWith(`http://s3.test/media/images/${ids.shaPoster}/1280?`), location);
      assert.equal(await (await deps.fetch(new Request(location))).text(), 'poster-small');

      // paths are case-insensitive, an index addresses the n-th image of a type
      assert.equal((await send('GET', `/items/${id}/images/primary/0`, null)).status, 302);
      const backdrop = await send('GET', `/Items/${id}/Images/Backdrop/0`, null);
      assert.ok(backdrop.headers.get('location')!.includes(`/images/${ids.shaBackdrop}/1280?`));
      assert.equal((await send('GET', `/Items/${id}/Images/Backdrop/1`, null)).status, 404);
      assert.equal((await send('GET', `/Items/${id}/Images/Logo`, null)).status, 404);
      assert.equal((await send('GET', `/Items/${id}/Images/Thumb`, null)).status, 404); // sha without ImageInfo was dropped
      assert.equal((await send('GET', `/Items/${id}/Images/Chapter/0`, null)).status, 404);
      assert.equal((await send('GET', `/Items/${'f'.repeat(32)}/Images/Primary`, null)).status, 404);
      assert.equal((await send('GET', `/Items/${n(ids.noOutput!)}/Images/Primary`, null)).status, 404);

      // an image item without a poster uses its own source as Primary
      const photo = await send('GET', `/Items/${n(ids.photo!)}/Images/Primary`, null);
      assert.ok(photo.headers.get('location')!.includes(`/images/${ids.shaPhoto}/1280?`));

      const head = await call('HEAD', `/Items/${id}/Images/Primary`, null);
      assert.equal(head?.status, 302);
      assert.equal(await head?.text(), '');
      assert.equal((await call('POST', `/Items/${id}/Images/Primary`, null)), null);
    });

    test('images: Proxy streams the object with the storage cache headers', async () => {
      const { send, ids, s3 } = await setupJellyfinApp(kind, { storage: { delivery: 'Proxy', cacheControl: 'public, max-age=60' } });
      const id = n(ids.movie!);
      s3.put('media', `images/${ids.shaPoster}/1280`, 'poster-small', 'image/jpeg');
      const res = await send('GET', `/Items/${id}/Images/Primary`, null);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/jpeg');
      assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
      assert.equal(await res.text(), 'poster-small');
      // not published to storage yet: the upstream status is passed on
      assert.equal((await send('GET', `/Items/${id}/Images/Backdrop`, null)).status, 404);
      const etag = res.headers.get('etag')!;
      assert.equal((await send('GET', `/Items/${id}/Images/Primary`, null, undefined, { 'if-none-match': etag })).status, 304);
    });

    test('images: no default streaming storage -> 404', async () => {
      const { send, ids } = await setupJellyfinApp(kind, { storage: { isDefaultStreaming: false } });
      assert.equal((await send('GET', `/Items/${n(ids.movie!)}/Images/Primary`, null)).status, 404);
    });

    test('image list describes the images with tags and sizes', async () => {
      const { get, getJson, ids } = await setupJellyfinApp(kind);
      const list = await getJson(`/Items/${n(ids.movie!)}/Images`);
      const primary = list.find((i: any) => i.ImageType === 'Primary');
      assert.deepEqual(primary, { ImageType: 'Primary', ImageTag: ids.shaPoster, Path: '', Width: 600, Height: 900 });
      const backdrop = list.find((i: any) => i.ImageType === 'Backdrop');
      assert.equal(backdrop.ImageIndex, 0);
      assert.equal(backdrop.Width, 1920);
      assert.equal((await get(`/Items/${n(ids.movie!)}/Images`, null)).status, 401);
      assert.equal((await get(`/Items/${'f'.repeat(32)}/Images`)).status, 404);
    });

    test('Trickplay routes are gone', async () => {
      const { call, token, ids } = await setupJellyfinApp(kind);
      assert.equal(await call('GET', `/Videos/${n(ids.movie!)}/Trickplay/320/tiles.m3u8`, token), null);
      assert.equal(await call('GET', `/Videos/${n(ids.movie!)}/Trickplay/320/0.jpg`, null), null);
    });
  });
}
