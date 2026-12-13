import type { AudioTrack, VideoRendition } from '../catalog/models.ts';

const H264 = 'h264';
const H265 = 'h265';

export const VideoCodecs = {
  H264,
  H265,

  /** Maps a Jellyfin/client codec name to h264 / h265, or null. */
  fromClientName(name: string | null | undefined): string | null {
    switch (name?.trim().toLowerCase()) {
      case 'h264': case 'avc': case 'avc1': case 'x264':
        return H264;
      case 'h265': case 'hevc': case 'hvc1': case 'hev1': case 'x265':
        return H265;
      default:
        return null;
    }
  },

  /** Parses a comma separated codec list such as `hevc,h264`; null or empty means unknown. */
  parse(list: string | null | undefined): Set<string> | null {
    if (list == null || list.trim() === '') return null;
    const set = new Set<string>();
    for (const part of list.split(',')) {
      if (part === '') continue;
      const c = VideoCodecs.fromClientName(part);
      if (c !== null) set.add(c);
    }
    return set;
  },

  toClientName(codec: string): string {
    return codec === H265 ? 'hevc' : codec;
  },

  /**
   * Picks one codec: H.265 when the client plays it, else H.264; unknown clients get H.264.
   * Mixing hvc1 and avc1 variants in one adaptive set is not reliable, so only one codec is handed out.
   */
  choose(available: Iterable<string>, client: ReadonlySet<string> | null): string | null {
    const have = new Set<string>();
    for (const a of available) have.add(a.toLowerCase());
    const order = client === null ? [H264, H265] : [H265, H264];
    for (const codec of order) {
      if (have.has(codec) && (client === null || client.has(codec))) return codec;
    }
    // Nothing the client declared: fall back to the most compatible codec there is.
    if (have.has(H264)) return H264;
    for (const first of have) return first;
    return null;
  },
};

/** Renditions handed to a client: one codec, at most the bit rate limit (else the lowest one), highest first. */
export function selectRenditions(all: Iterable<VideoRendition>, clientCodecs: ReadonlySet<string> | null,
  maxBitrate: number | null, audioBitrate = 0): VideoRendition[] {
  const list = [...all];
  const codec = VideoCodecs.choose(list.map(r => r.codec), clientCodecs);
  let candidates = list.filter(r => codec !== null && r.codec.toLowerCase() === codec.toLowerCase());
  if (maxBitrate !== null && maxBitrate > 0) {
    const fitting = candidates.filter(r => r.bitRate + audioBitrate <= maxBitrate);
    candidates = fitting.length > 0 ? fitting : [...candidates].sort((a, b) => a.bitRate - b.bitRate).slice(0, 1);
  }
  return [...candidates].sort((a, b) => b.height - a.height || b.bitRate - a.bitRate);
}

function formatFrameRate(v: number): string {
  return String(Number(v.toFixed(3)));
}

/** Writes a master playlist with one audio group (every track, the selected one default) and the given video variants. */
export function buildMaster(video: readonly VideoRendition[], audio: readonly AudioTrack[], selectedAudioTrack: number | null,
  videoUri: (v: VideoRendition) => string, audioUri: (a: AudioTrack) => string): string {
  let sb = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n';
  const selected = audio.find(a => a.trackIndex === selectedAudioTrack) ?? audio.find(a => a.isDefault) ?? audio[0] ?? null;

  if (video.length === 0) {
    // Audio only: each track is its own variant.
    const ordered = [...audio].sort((a, b) => Number(b === selected) - Number(a === selected));
    for (const a of ordered) {
      sb += `#EXT-X-STREAM-INF:BANDWIDTH=${a.bitRate},CODECS="${a.codecs}"\n${audioUri(a)}\n`;
    }
    return sb;
  }

  for (const a of audio) {
    const on = a === selected ? 'YES' : 'NO';
    const name = quote(a.title ?? languageName(a.language) ?? `Audio ${a.trackIndex + 1}`);
    sb += `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="${name}"`;
    if (a.language) sb += `,LANGUAGE="${quote(a.language)}"`;
    sb += `,DEFAULT=${on},AUTOSELECT=${on},CHANNELS="${a.channels}",URI="${audioUri(a)}"\n`;
  }

  const audioRate = selected?.bitRate ?? 0;
  for (const v of video) {
    const codecs = selected === null ? v.codecs : `${v.codecs},${selected.codecs}`;
    sb += `#EXT-X-STREAM-INF:BANDWIDTH=${Math.max(v.peakBitRate, v.bitRate) + audioRate},AVERAGE-BANDWIDTH=${v.bitRate + audioRate},CODECS="${codecs}",RESOLUTION=${v.width}x${v.height},FRAME-RATE=${formatFrameRate(v.frameRate)}`;
    if (selected !== null) sb += ',AUDIO="audio"';
    sb += `\n${videoUri(v)}\n`;
  }
  return sb;
}

function unescape(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Rewrites the URIs of a media playlist (segment lines and URI="..." attributes) to absolute URLs. */
export function rewriteMedia(playlist: string, playlistKey: string, urlForKey: (key: string) => string): string {
  const slash = playlistKey.lastIndexOf('/');
  const dir = slash >= 0 ? playlistKey.slice(0, slash + 1) : '';
  const resolve = (uri: string): string => {
    if (uri.includes('://')) return uri;
    const query = uri.indexOf('?');
    const path = query >= 0 ? uri.slice(0, query) : uri;
    return urlForKey(combine(dir, unescape(path)));
  };

  let sb = '';
  for (const raw of playlist.replaceAll('\r\n', '\n').split('\n')) {
    const line = raw.trimEnd();
    if (line.length === 0) continue;
    if (line.startsWith('#')) {
      sb += line.replace(/URI="([^"]*)"/g, (_m, u: string) => `URI="${resolve(u)}"`);
    } else {
      sb += resolve(line.trim());
    }
    sb += '\n';
  }
  return sb;
}

/** Joins a key directory and a relative path, resolving "." and "..". */
export function combine(dir: string, relative: string): string {
  if (relative.startsWith('/')) return relative.replace(/^\/+/, '');
  const parts = dir.split('/').filter(p => p !== '');
  for (const part of relative.split('/')) {
    if (part === '..') {
      parts.pop();
    } else if (part.length > 0 && part !== '.') {
      parts.push(part);
    }
  }
  return parts.join('/');
}

function quote(s: string): string {
  return s.replaceAll('"', "'");
}

const THREE_TO_TWO: Record<string, string> = {
  jpn: 'ja', chi: 'zh', zho: 'zh', eng: 'en', kor: 'ko', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de',
  spa: 'es', ita: 'it', rus: 'ru', por: 'pt', tha: 'th', vie: 'vi',
};

export function languageName(code: string | null | undefined): string | null {
  if (!code) return null;
  try {
    const lower = code.toLowerCase();
    const two = THREE_TO_TWO[lower] ?? lower;
    return new Intl.DisplayNames([two], { type: 'language' }).of(two) ?? code;
  } catch {
    return code;
  }
}
