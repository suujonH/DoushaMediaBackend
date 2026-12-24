using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using Jellyfin.Data.Enums;
using MediaBrowser.Model.Dlna;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.MediaInfo;

namespace Jellyfin.Dousha.Playback;

/// <summary>What a PlaybackInfo request asked for.</summary>
public sealed record PlaybackOptions(
    long? MaxStreamingBitrate,
    int? AudioStreamIndex,
    int? SubtitleStreamIndex,
    IReadOnlySet<string>? Codecs,
    bool? AllowVideoStreamCopy,
    bool? AllowAudioStreamCopy);

/// <summary>The single HLS media source of an uploaded item.</summary>
public static class PlaybackSources
{
    /// <summary>Video codecs of the HLS video transcoding profiles of a DeviceProfile.</summary>
    public static IReadOnlySet<string>? ClientCodecs(DeviceProfile? profile)
    {
        HashSet<string>? codecs = null;
        foreach (var entry in profile?.TranscodingProfiles ?? [])
        {
            if (entry.Type == DlnaProfileType.Video && entry.Protocol == MediaStreamProtocol.hls)
            {
                codecs ??= new HashSet<string>(StringComparer.Ordinal);
                codecs.UnionWith(VideoCodecs.Parse(entry.VideoCodec) ?? new HashSet<string>());
            }
        }

        return codecs;
    }

    /// <summary><paramref name="stored"/> is Jellyfin's own source; only its subtitle streams and choices are kept.</summary>
    public static MediaSourceInfo Build(MediaEntry media, Guid itemId, string? name, MediaSourceInfo? stored, PlaybackOptions options, string playSessionId, string token)
    {
        var id = itemId.ToString("N", CultureInfo.InvariantCulture);
        var audio = HlsPlaylists.PickAudio(media, options.AudioStreamIndex);
        var renditions = HlsPlaylists.SelectRenditions(media.Video, options.Codecs, options.MaxStreamingBitrate, audio?.BitRate ?? 0);
        var shown = renditions.Count > 0 ? renditions[0] : null;
        var apiKey = "ApiKey=" + Uri.EscapeDataString(token);
        var streams = new List<MediaStream>();
        if (shown is not null)
        {
            var hevc = string.Equals(shown.Codec, VideoCodecs.H265, StringComparison.OrdinalIgnoreCase);
            streams.Add(new MediaStream
            {
                Type = MediaStreamType.Video,
                Index = 0,
                Codec = VideoCodecs.ToClientName(shown.Codec),
                CodecTag = shown.Codecs.Split('.')[0],
                Profile = hevc ? "Main" : "High",
                Width = shown.Width,
                Height = shown.Height,
                BitRate = (int)Math.Min(shown.BitRate, int.MaxValue),
                AverageFrameRate = (float)shown.FrameRate,
                RealFrameRate = (float)shown.FrameRate,
                AspectRatio = string.Create(CultureInfo.InvariantCulture, $"{shown.Width}:{shown.Height}"),
                IsDefault = true
            });
        }

        var audioIndex = (int?)null;
        foreach (var track in media.Audio)
        {
            if (track == audio)
            {
                audioIndex = streams.Count;
            }

            streams.Add(new MediaStream
            {
                Type = MediaStreamType.Audio,
                Index = streams.Count,
                Codec = track.Codec,
                Language = track.Language,
                Title = track.Title,
                Channels = track.Channels,
                ChannelLayout = track.Channels switch { 1 => "mono", 2 => "stereo", 6 => "5.1", 8 => "7.1", _ => null },
                BitRate = (int)Math.Min(track.BitRate, int.MaxValue),
                SampleRate = 48000,
                IsDefault = track.IsDefault
            });
        }

        // Clone: the stored streams must keep their local paths for Jellyfin itself.
        var subtitles = (stored?.MediaStreams ?? []).Where(s => s.Type == MediaStreamType.Subtitle)
            .Select(s => JsonSerializer.Deserialize<MediaStream>(JsonSerializer.SerializeToUtf8Bytes(s))!);
        foreach (var subtitle in subtitles)
        {
            if (MediaStream.IsPgsFormat(subtitle.Codec) || subtitle.IsTextSubtitleStream)
            {
                var format = MediaStream.IsPgsFormat(subtitle.Codec) ? "sup"
                    : subtitle.Codec?.ToLowerInvariant() is "ass" or "ssa" ? "ass" : "vtt";
                subtitle.DeliveryMethod = SubtitleDeliveryMethod.External;
                subtitle.DeliveryUrl = string.Create(CultureInfo.InvariantCulture, $"/Videos/{id}/{id}/Subtitles/{subtitle.Index}/0/Stream.{format}?{apiKey}");
                subtitle.IsExternalUrl = false;
                subtitle.SupportsExternalStream = true;
            }

            subtitle.Path = null;
            streams.Add(subtitle);
        }

        var shownSubtitles = streams.Where(s => s.Type == MediaStreamType.Subtitle).ToList();
        bool Valid(int? index) => index == -1 || shownSubtitles.Any(s => s.Index == index);
        var subtitleIndex = Valid(options.SubtitleStreamIndex) ? options.SubtitleStreamIndex
            : Valid(stored?.DefaultSubtitleStreamIndex) ? stored!.DefaultSubtitleStreamIndex
            : shownSubtitles.FirstOrDefault(s => s.IsDefault || s.IsForced)?.Index ?? -1;

        var url = $"/videos/{id}/master.m3u8?MediaSourceId={id}&PlaySessionId={playSessionId}";
        if (options.Codecs is { Count: > 0 })
        {
            url += "&VideoCodec=" + string.Join(',', options.Codecs.OrderByDescending(c => c, StringComparer.Ordinal).Select(VideoCodecs.ToClientName));
        }

        if (options.AudioStreamIndex is not null && audioIndex is not null)
        {
            url += "&AudioStreamIndex=" + audioIndex.Value.ToString(CultureInfo.InvariantCulture);
        }

        if (options.MaxStreamingBitrate is > 0)
        {
            url += "&MaxStreamingBitrate=" + options.MaxStreamingBitrate.Value.ToString(CultureInfo.InvariantCulture);
        }

        if (options.AllowVideoStreamCopy == false)
        {
            url += "&AllowVideoStreamCopy=false";
        }

        if (options.AllowAudioStreamCopy == false)
        {
            url += "&AllowAudioStreamCopy=false";
        }

        var bitrate = (shown?.BitRate ?? 0) + (audio?.BitRate ?? 0);
        return new MediaSourceInfo
        {
            Id = id,
            Name = name,
            Path = string.Empty,
            Protocol = MediaProtocol.Http,
            Container = "mp4",
            ETag = stored?.ETag,
            RunTimeTicks = media.DurationMs * TimeSpan.TicksPerMillisecond,
            Bitrate = (int)Math.Min(bitrate, int.MaxValue),
            MediaStreams = streams,
            MediaAttachments = [],
            SupportsDirectPlay = false,
            SupportsDirectStream = false,
            SupportsTranscoding = true,
            SupportsProbing = false,
            TranscodingUrl = url + "&" + apiKey,
            TranscodingSubProtocol = MediaStreamProtocol.hls,
            TranscodingContainer = "mp4",
            VideoType = shown is null ? null : MediaBrowser.Model.Entities.VideoType.VideoFile,
            DefaultAudioStreamIndex = audioIndex,
            DefaultSubtitleStreamIndex = subtitleIndex
        };
    }
}
