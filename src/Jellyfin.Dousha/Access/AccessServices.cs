using Jellyfin.Data.Events.Users;
using MediaBrowser.Controller.Events;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Dousha.Access;

internal static class AccessServices
{
    public static IServiceCollection AddDoushaAccess(this IServiceCollection services)
    {
        services.AddSingleton<TicketStore>();
        services.AddSingleton<AccessRevoker>();
        services.AddSingleton<IAccessRevoker>(s => s.GetRequiredService<AccessRevoker>());
        services.AddSingleton<WorkerClient>();
        services.AddSingleton<WorkerGrants>();
        services.AddHostedService<RevocationService>();
        services.AddScoped<IEventConsumer<UserDeletedEventArgs>, UserRevocationConsumer>();
        services.AddScoped<IEventConsumer<UserPasswordChangedEventArgs>, UserRevocationConsumer>();
        services.AddScoped<IEventConsumer<UserLockedOutEventArgs>, UserRevocationConsumer>();
        services.AddSingleton<ApiKeyRevokeFilter>();
        services.Configure<MvcOptions>(o => o.Filters.AddService<ApiKeyRevokeFilter>());
        return services;
    }
}
