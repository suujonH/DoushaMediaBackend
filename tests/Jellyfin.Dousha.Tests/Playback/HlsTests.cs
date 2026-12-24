using System;
using System.Linq;
using Jellyfin.Dousha.Playback;
using Xunit;

namespace Jellyfin.Dousha.Tests.Playback;

public static class HlsTests
{
    [Theory]
    [InlineData("hevc,h264", "h265")]
    [InlineData("h264", "h264")]
    [InlineData(null, "h264")]
    [InlineData("vp9", "h264")]
    public static void Codec_follows_the_client(string? client, string expected)
        => Assert.Equal(expected, VideoCodecs.Choose(["h265", "h264"], VideoCodecs.Parse(client)));

    [Fact]
    public static void Renditions_respect_the_bit_rate()
    {
        var video = Media.Entry.Video;
        Assert.Equal(["h264-1080", "h264-480"], HlsPlaylists.SelectRenditions(video, null, null).Select(r => r.Id));
        Assert.Equal(["h264-480"], HlsPlaylists.SelectRenditions(video, null, 2_000_000).Select(r => r.Id));
        Assert.Equal(["h264-480"], HlsPlaylists.SelectRenditions(video, null, 10).Select(r => r.Id));
    }

    [Fact]
    public static void Master_marks_the_selected_audio()
    {
        // Stream index 1 is the first audio track.
        var selected = HlsPlaylists.PickAudio(Media.Entry, 1);
        Assert.Equal(0, selected!.TrackIndex);
        Assert.Equal(1, HlsPlaylists.PickAudio(Media.Entry, null)!.TrackIndex);

        var text = HlsPlaylists.BuildMaster(Media.Entry.Video, Media.Entry.Audio, selected, v => "v/" + v.Id, a => "a/" + a.TrackIndex);

        Assert.Contains("DEFAULT=YES,AUTOSELECT=YES,CHANNELS=\"2\",URI=\"a/0\"", text, StringComparison.Ordinal);
        Assert.Contains("NAME=\"Com'm\"", text, StringComparison.Ordinal);
        Assert.Contains("BANDWIDTH=6128000,AVERAGE-BANDWIDTH=5128000,CODECS=\"avc1.640028,mp4a.40.2\",RESOLUTION=1920x1080,FRAME-RATE=23.976,AUDIO=\"audio\"\nv/h264-1080\n", text, StringComparison.Ordinal);
    }

    [Fact]
    public static void Media_uris_are_rewritten()
    {
        var source = "#EXTM3U\r\n#EXT-X-MAP:URI=\"init%20x.mp4\",BYTERANGE=\"800@0\"\r\nseg1.m4s?x=1\r\n\r\n../s.vtt\r\n";

        Assert.Equal(
            "#EXTM3U\n#EXT-X-MAP:URI=\"<media/a/v/init x.mp4>\",BYTERANGE=\"800@0\"\n<media/a/v/seg1.m4s>\n<media/a/s.vtt>\n",
            HlsPlaylists.RewriteMedia(source, "media/a/v/p.m3u8", k => "<" + k + ">"));
    }
}
