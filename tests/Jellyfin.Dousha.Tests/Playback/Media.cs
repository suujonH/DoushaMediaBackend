using System;

namespace Jellyfin.Dousha.Tests.Playback;

internal static class Media
{
    public const string Prefix = "media/a/";

    public static readonly MediaEntry Entry = new(
        Guid.Parse("11111111-2222-3333-4444-555555555555"),
        "s1",
        Prefix,
        60_000,
        [
            new VideoRendition("h264-1080", "h264", "avc1.640028", 1920, 1080, 23.976, 5_000_000, 6_000_000, Prefix + "v1.mp4", Prefix + "v1.m3u8"),
            new VideoRendition("h264-480", "h264", "avc1.64001f", 854, 480, 23.976, 1_000_000, 1_200_000, Prefix + "v2.mp4", Prefix + "v2.m3u8"),
            new VideoRendition("h265-1080", "h265", "hvc1.2.4.L120.90", 1920, 1080, 23.976, 3_000_000, 3_500_000, Prefix + "v3.mp4", Prefix + "v3.m3u8")
        ],
        [
            new AudioRendition(0, "aac", "mp4a.40.2", 2, 128_000, "jpn", null, false, Prefix + "a0.mp4", Prefix + "a0.m3u8"),
            new AudioRendition(1, "aac", "mp4a.40.2", 6, 384_000, "eng", "Com\"m", true, Prefix + "a1.mp4", Prefix + "a1.m3u8")
        ],
        [new SubtitleRendition(0, "webvtt", "chi", null, true, false, Prefix + "s0.vtt")]);
}
