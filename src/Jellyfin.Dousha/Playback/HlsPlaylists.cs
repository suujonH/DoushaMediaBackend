using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

namespace Jellyfin.Dousha.Playback;

public static partial class HlsPlaylists
{
    /// <summary>Renditions handed to a client: one codec, at most the bit rate limit (else the lowest one), highest first.</summary>
    public static IReadOnlyList<VideoRendition> SelectRenditions(IReadOnlyList<VideoRendition> all, IReadOnlySet<string>? clientCodecs, long? maxBitrate, long audioBitrate = 0)
    {
        var codec = VideoCodecs.Choose(all.Select(r => r.Codec), clientCodecs);
        var candidates = all.Where(r => string.Equals(r.Codec, codec, StringComparison.OrdinalIgnoreCase)).ToList();
        if (maxBitrate is > 0)
        {
            var fitting = candidates.Where(r => r.BitRate + audioBitrate <= maxBitrate.Value).ToList();
            candidates = fitting.Count > 0 ? fitting : candidates.OrderBy(r => r.BitRate).Take(1).ToList();
        }

        return candidates.OrderByDescending(r => r.Height).ThenByDescending(r => r.BitRate).ToList();
    }

    /// <summary>The audio track with this Jellyfin stream index, else the default one.</summary>
    public static AudioRendition? PickAudio(MediaEntry media, int? streamIndex)
    {
        var i = streamIndex - (media.Video.Count > 0 ? 1 : 0);
        return i >= 0 && i < media.Audio.Count
            ? media.Audio[i.Value]
            : media.Audio.FirstOrDefault(a => a.IsDefault) ?? (media.Audio.Count > 0 ? media.Audio[0] : null);
    }

    /// <summary>Writes a master playlist with one audio group (every track, the selected one default) and the given video variants.</summary>
    public static string BuildMaster(
        IReadOnlyList<VideoRendition> video,
        IReadOnlyList<AudioRendition> audio,
        AudioRendition? selected,
        Func<VideoRendition, string> videoUri,
        Func<AudioRendition, string> audioUri)
    {
        var sb = new StringBuilder("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n");
        if (video.Count == 0)
        {
            // Audio only: each track is its own variant.
            foreach (var a in audio.OrderByDescending(a => a == selected))
            {
                sb.Append(CultureInfo.InvariantCulture, $"#EXT-X-STREAM-INF:BANDWIDTH={a.BitRate},CODECS=\"{a.Codecs}\"\n");
                sb.Append(audioUri(a)).Append('\n');
            }

            return sb.ToString();
        }

        foreach (var a in audio)
        {
            var on = a == selected ? "YES" : "NO";
            var name = Quote(a.Title ?? LanguageName(a.Language) ?? $"Audio {a.TrackIndex + 1}");
            sb.Append(CultureInfo.InvariantCulture, $"#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"{name}\"");
            if (!string.IsNullOrEmpty(a.Language))
            {
                sb.Append(",LANGUAGE=\"").Append(Quote(a.Language)).Append('"');
            }

            sb.Append(CultureInfo.InvariantCulture, $",DEFAULT={on},AUTOSELECT={on},CHANNELS=\"{a.Channels}\",URI=\"{audioUri(a)}\"\n");
        }

        var audioRate = selected?.BitRate ?? 0;
        foreach (var v in video)
        {
            var codecs = selected is null ? v.Codecs : $"{v.Codecs},{selected.Codecs}";
            sb.Append(
                CultureInfo.InvariantCulture,
                $"#EXT-X-STREAM-INF:BANDWIDTH={Math.Max(v.PeakBitRate, v.BitRate) + audioRate},AVERAGE-BANDWIDTH={v.BitRate + audioRate},CODECS=\"{codecs}\",RESOLUTION={v.Width}x{v.Height},FRAME-RATE={v.FrameRate.ToString("0.###", CultureInfo.InvariantCulture)}");
            if (selected is not null)
            {
                sb.Append(",AUDIO=\"audio\"");
            }

            sb.Append('\n').Append(videoUri(v)).Append('\n');
        }

        return sb.ToString();
    }

    /// <summary>Rewrites the URIs of a media playlist (segment lines and URI="..." attributes).</summary>
    public static string RewriteMedia(string playlist, string playlistKey, Func<string, string> urlForKey)
    {
        var dir = playlistKey[..(playlistKey.LastIndexOf('/') + 1)];
        string Resolve(string uri)
        {
            if (uri.Contains("://", StringComparison.Ordinal))
            {
                return uri;
            }

            var query = uri.IndexOf('?', StringComparison.Ordinal);
            var path = query >= 0 ? uri[..query] : uri;
            return urlForKey(Combine(dir, Uri.UnescapeDataString(path)));
        }

        var sb = new StringBuilder(playlist.Length * 2);
        foreach (var raw in playlist.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n'))
        {
            var line = raw.TrimEnd();
            if (line.Length == 0)
            {
                continue;
            }

            if (line.StartsWith('#'))
            {
                sb.Append(UriAttribute().Replace(line, m => "URI=\"" + Resolve(m.Groups[1].Value) + "\""));
            }
            else
            {
                sb.Append(Resolve(line.Trim()));
            }

            sb.Append('\n');
        }

        return sb.ToString();
    }

    /// <summary>Joins a key directory and a relative path, resolving "." and "..".</summary>
    public static string Combine(string dir, string relative)
    {
        if (relative.StartsWith('/'))
        {
            return relative.TrimStart('/');
        }

        var parts = new List<string>(dir.Split('/', StringSplitOptions.RemoveEmptyEntries));
        foreach (var part in relative.Split('/'))
        {
            if (part == "..")
            {
                if (parts.Count > 0)
                {
                    parts.RemoveAt(parts.Count - 1);
                }
            }
            else if (part.Length > 0 && part != ".")
            {
                parts.Add(part);
            }
        }

        return string.Join('/', parts);
    }

    private static string Quote(string s) => s.Replace('"', '\'').Replace('\n', ' ').Replace('\r', ' ');

    private static string? LanguageName(string? code)
    {
        if (string.IsNullOrEmpty(code))
        {
            return null;
        }

        var culture = CultureInfo.GetCultures(CultureTypes.NeutralCultures)
            .FirstOrDefault(c => string.Equals(c.ThreeLetterISOLanguageName, code, StringComparison.OrdinalIgnoreCase)
                                 || string.Equals(c.TwoLetterISOLanguageName, code, StringComparison.OrdinalIgnoreCase));
        return culture?.NativeName ?? code;
    }

    [GeneratedRegex("URI=\"([^\"]*)\"", RegexOptions.CultureInvariant)]
    private static partial Regex UriAttribute();
}
