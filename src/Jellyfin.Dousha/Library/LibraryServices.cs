using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Dousha.Library;

internal static class LibraryServices
{
    public static IServiceCollection AddDoushaLibrary(this IServiceCollection services)
    {
        services.AddSingleton<LibraryState>();
        services.AddSingleton<MediaIndex>();
        services.AddSingleton<IMediaIndex>(provider => provider.GetRequiredService<MediaIndex>());
        services.AddSingleton<LibraryFolders>();
        services.AddSingleton<LibraryFiles>();
        services.AddSingleton<LibraryApplier>();
        services.AddHostedService<LibraryWorker>();
        return services;
    }
}
