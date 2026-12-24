using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Dousha.Storage;

internal static class StorageServices
{
    public static IServiceCollection AddDoushaStorage(this IServiceCollection services)
    {
        services.AddSingleton<IObjectReader, ObjectReader>();
        services.AddSingleton<PlaylistCache>();
        return services;
    }
}
