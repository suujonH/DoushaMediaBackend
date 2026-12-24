using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Dousha.Playback;

internal static class PlaybackServices
{
    public static IServiceCollection AddDoushaPlayback(this IServiceCollection services)
    {
        services.AddSingleton<DoushaPlaybackFilter>();
        services.Configure<MvcOptions>(o => o.Filters.AddService<DoushaPlaybackFilter>());
        return services;
    }
}
