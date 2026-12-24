using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Dousha.Sync;

internal static class SyncServices
{
    public static IServiceCollection AddDoushaSync(this IServiceCollection services)
    {
        services.AddSingleton<SyncStore>();
        services.AddSingleton<ConfigStore>();
        services.AddSingleton<IDoushaConfigStore>(provider => provider.GetRequiredService<ConfigStore>());
        return services;
    }
}
