using DoushaMediaBackend.Auth;
using DoushaMediaBackend.Catalog;
using DoushaMediaBackend.State;
using Microsoft.Extensions.Options;

namespace DoushaMediaBackend.Jellyfin;

public static class JellyfinContext
{
    public const string ServerVersion = "10.11.0";

    /// <summary>
    /// The user a request acts for: the session user, or the user in the route when an admin asks for someone else.
    /// </summary>
    public static Guid EffectiveUserId(this HttpContext ctx, string? routeUserId = null)
    {
        var session = ctx.Session();
        var requested = Ids.Parse(routeUserId) ?? Ids.Parse(ctx.Request.Query["userId"].ToString());
        return requested is { } r && r != Guid.Empty && session.IsAdmin ? r : session.UserId;
    }

    public static UserView View(this HttpContext ctx, string? routeUserId = null)
    {
        var services = ctx.RequestServices;
        var state = services.GetRequiredService<StateStore>();
        var userId = ctx.EffectiveUserId(routeUserId);
        return new UserView(services.GetRequiredService<CatalogStore>().Current, userId, state.GetUserData(userId), state.ServerId);
    }

    public static UserDto ToDto(UserRecord user, StateStore state, DoushaOptions options) => new()
    {
        Name = user.Name,
        ServerId = state.ServerId,
        ServerName = options.ServerName,
        Id = Ids.N(user.Id),
        HasPassword = user.HasPassword,
        HasConfiguredPassword = user.HasPassword,
        HasConfiguredEasyPassword = false,
        EnableAutoLogin = false,
        LastLoginDate = user.LastLoginAt is { } l ? ItemMapper.FromMs(l) : null,
        LastActivityDate = user.LastActivityAt is { } a ? ItemMapper.FromMs(a) : null,
        Policy = new UserPolicyDto { IsAdministrator = user.IsAdmin },
    };

    public static SessionInfoDto ToSessionDto(TokenRecord? token, UserRecord user, ClientInfo client, StateStore state) => new()
    {
        Id = token is null ? Ids.N(Guid.Empty) : Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(token.Token)))[..32],
        UserId = Ids.N(user.Id),
        UserName = user.Name,
        Client = token?.Client ?? client.Client,
        DeviceName = token?.DeviceName ?? client.Device,
        DeviceId = token?.DeviceId ?? client.DeviceId,
        ApplicationVersion = token?.AppVersion ?? client.Version,
        LastActivityDate = ItemMapper.FromMs(token?.LastSeenAt ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()),
        LastPlaybackCheckIn = ItemMapper.FromMs(token?.LastSeenAt ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()),
        ServerId = state.ServerId,
    };

    public static DoushaOptions Options(this HttpContext ctx) => ctx.RequestServices.GetRequiredService<IOptions<DoushaOptions>>().Value;

    /// <summary>Resolves a catalog item visible through the Jellyfin API.</summary>
    public static CatalogItem? FindItem(this UserView view, string? id) =>
        Ids.Parse(id) is { } g && view.Catalog.Items.TryGetValue(g, out var item) ? item : null;
}
