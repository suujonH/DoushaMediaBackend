using Jellyfin.Dousha.Access;
using Jellyfin.Dousha.Library;
using Jellyfin.Dousha.Playback;
using Jellyfin.Dousha.Storage;
using Jellyfin.Dousha.Sync;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Dousha;

public static class DoushaServiceCollectionExtensions
{
    public static IServiceCollection AddDousha(this IServiceCollection services)
    {
        services.AddSingleton<DoushaDatabase>();
        services.AddDoushaStorage();
        services.AddDoushaAccess();
        services.AddDoushaPlayback();
        services.AddDoushaSync();
        services.AddDoushaLibrary();
        return services;
    }
}
