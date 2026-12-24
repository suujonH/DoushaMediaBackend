using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using MediaBrowser.Model.Entities;

namespace Jellyfin.Dousha.Library;

internal static class MediaStreams
{
    public static bool IsText(SubtitleRendition subtitle) => string.Equals(subtitle.Format, "webvtt", StringComparison.OrdinalIgnoreCase);

    /// <summary>Where the server keeps its copy of a subtitle.</summary>
    public static string SubtitlePath(string directory, SubtitleRendition subtitle)
        => Path.Combine(directory, Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(subtitle.Key))) + (IsText(subtitle) ? ".vtt" : ".sup"));

    /// <summary>Index 0 is the best video rendition, then the audio tracks, then the subtitles.</summary>
    public static List<MediaStream> Build(MediaEntry media, string subtitleDirectory)
    {
        var streams = new List<MediaStream>();
        if (media.Video.Count > 0)
        {
            var video = media.Video[0];
            var hevc = video.Codec == "h265";
            streams.Add(new MediaStream
            {
                Type = MediaStreamType.Video,
                Index = streams.Count,
                Codec = hevc ? "hevc" : video.Codec,
                CodecTag = video.Codecs.Split('.')[0],
                Profile = hevc ? "Main" : "High",
                Width = video.Width,
                Height = video.Height,
                BitRate = (int)video.BitRate,
                AverageFrameRate = (float)video.FrameRate,
                RealFrameRate = (float)video.FrameRate,
                AspectRatio = string.Create(CultureInfo.InvariantCulture, $"{video.Width}:{video.Height}"),
                IsDefault = true
            });
        }

        foreach (var audio in media.Audio)
        {
            streams.Add(new MediaStream
            {
                Type = MediaStreamType.Audio,
                Index = streams.Count,
                Codec = audio.Codec,
                Language = audio.Language,
                Title = audio.Title,
                Channels = audio.Channels,
                ChannelLayout = audio.Channels switch { 1 => "mono", 2 => "stereo", 6 => "5.1", 8 => "7.1", _ => null },
                BitRate = (int)audio.BitRate,
                SampleRate = 48000,
                IsDefault = audio.IsDefault
            });
        }

        foreach (var subtitle in media.Subtitles)
        {
            streams.Add(new MediaStream
            {
                Type = MediaStreamType.Subtitle,
                Index = streams.Count,
                Codec = IsText(subtitle) ? "webvtt" : "pgssub",
                Language = subtitle.Language,
                Title = subtitle.Title,
                IsDefault = subtitle.IsDefault,
                IsForced = subtitle.IsForced,
                IsExternal = true,
                SupportsExternalStream = true,
                Path = SubtitlePath(subtitleDirectory, subtitle)
            });
        }

        return streams;
    }
}
