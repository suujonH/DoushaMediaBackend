using Xunit;

namespace Jellyfin.Dousha.Tests;

public static class DoushaPathTests
{
    [Fact]
    public static void Is_only_matches_our_scheme()
    {
        Assert.True(DoushaPath.Is(DoushaPath.For("movie", "1")));
        Assert.False(DoushaPath.Is(null));
        Assert.False(DoushaPath.Is("/media/a.mkv"));
    }
}
