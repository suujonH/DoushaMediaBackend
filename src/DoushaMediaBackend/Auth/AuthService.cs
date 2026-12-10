using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using DoushaMediaBackend.State;
using Microsoft.Extensions.Options;

namespace DoushaMediaBackend.Auth;

/// <summary>Client fields of the Jellyfin authorization header.</summary>
public sealed record ClientInfo(string? Client, string? Device, string? DeviceId, string? Version, string? Token);

public sealed record AuthSession(UserRecord User, TokenRecord? TokenRecord, ClientInfo Client, string AccessToken)
{
    public Guid UserId => User.Id;
    public bool IsAdmin => User.IsAdmin;
}

public sealed class AuthService
{
    private const string SessionKey = "dousha.session";
    private readonly StateStore _state;
    private readonly DoushaOptions _options;
    private readonly ConcurrentDictionary<string, long> _lastTouch = new();

    public AuthService(StateStore state, IOptions<DoushaOptions> options)
    {
        _state = state;
        _options = options.Value;
    }

    /// <summary>
    /// Parses <c>Authorization: MediaBrowser k="v", ...</c> (also Emby / X-Emby-Authorization) plus the token-only headers and query keys.
    /// </summary>
    public static ClientInfo ParseClient(HttpRequest request)
    {
        var header = request.Headers.Authorization.ToString();
        if (string.IsNullOrEmpty(header))
        {
            header = request.Headers["X-Emby-Authorization"].ToString();
        }

        var values = ParseParameters(header);
        values.TryGetValue("Token", out var token);
        if (string.IsNullOrEmpty(token))
        {
            token = FirstNonEmpty(request.Headers["X-Emby-Token"], request.Headers["X-MediaBrowser-Token"],
                request.Query["api_key"], request.Query["ApiKey"], request.Query["apikey"]);
        }

        values.TryGetValue("Client", out var client);
        values.TryGetValue("Device", out var device);
        values.TryGetValue("DeviceId", out var deviceId);
        values.TryGetValue("Version", out var version);
        return new ClientInfo(client, device, deviceId, version, token);
    }

    private static string? FirstNonEmpty(params string?[] values) => values.FirstOrDefault(v => !string.IsNullOrEmpty(v));

    internal static Dictionary<string, string> ParseParameters(string header)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (string.IsNullOrWhiteSpace(header))
        {
            return result;
        }

        var space = header.IndexOf(' ');
        var scheme = space < 0 ? header : header[..space];
        if (!scheme.Equals("MediaBrowser", StringComparison.OrdinalIgnoreCase) && !scheme.Equals("Emby", StringComparison.OrdinalIgnoreCase))
        {
            return result;
        }

        var rest = space < 0 ? "" : header[(space + 1)..];
        var i = 0;
        while (i < rest.Length)
        {
            while (i < rest.Length && (rest[i] == ',' || char.IsWhiteSpace(rest[i])))
            {
                i++;
            }

            var eq = rest.IndexOf('=', i);
            if (eq < 0)
            {
                break;
            }

            var key = rest[i..eq].Trim();
            i = eq + 1;
            string value;
            if (i < rest.Length && rest[i] == '"')
            {
                var end = rest.IndexOf('"', i + 1);
                if (end < 0)
                {
                    end = rest.Length;
                }

                value = rest[(i + 1)..end];
                i = end + 1;
            }
            else
            {
                var end = rest.IndexOf(',', i);
                if (end < 0)
                {
                    end = rest.Length;
                }

                value = rest[i..end].Trim();
                i = end;
            }

            result[key] = Uri.UnescapeDataString(value);
        }

        return result;
    }

    public AuthSession? Authenticate(HttpContext context)
    {
        if (context.Items.TryGetValue(SessionKey, out var cached))
        {
            return cached as AuthSession;
        }

        var client = ParseClient(context.Request);
        AuthSession? session = null;
        if (!string.IsNullOrEmpty(client.Token))
        {
            if (!string.IsNullOrEmpty(_options.ApiKey) && FixedEquals(client.Token, _options.ApiKey))
            {
                var admin = _state.GetUsers().FirstOrDefault(u => u.IsAdmin)
                    ?? new UserRecord(Guid.Empty, "api", null, true, 0, null, null);
                session = new AuthSession(admin, null, client, client.Token);
            }
            else if (_state.GetToken(client.Token) is { } token && _state.GetUser(token.UserId) is { } user)
            {
                session = new AuthSession(user, token, client, client.Token);
                Touch(token.Token);
            }
        }

        context.Items[SessionKey] = session;
        return session;
    }

    private void Touch(string token)
    {
        var now = Environment.TickCount64;
        if (_lastTouch.TryGetValue(token, out var last) && now - last < 60_000)
        {
            return;
        }

        _lastTouch[token] = now;
        _state.TouchToken(token);
    }

    private static bool FixedEquals(string a, string b) =>
        CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(a), Encoding.UTF8.GetBytes(b));
}

public static class AuthExtensions
{
    /// <summary>Rejects requests without a valid token with 401.</summary>
    public static TBuilder RequireJellyfinAuth<TBuilder>(this TBuilder builder) where TBuilder : IEndpointConventionBuilder =>
        builder.AddEndpointFilter(async (ctx, next) =>
        {
            var auth = ctx.HttpContext.RequestServices.GetRequiredService<AuthService>();
            return auth.Authenticate(ctx.HttpContext) is null ? Results.Unauthorized() : await next(ctx);
        });

    public static TBuilder RequireAdmin<TBuilder>(this TBuilder builder) where TBuilder : IEndpointConventionBuilder =>
        builder.AddEndpointFilter(async (ctx, next) =>
        {
            var auth = ctx.HttpContext.RequestServices.GetRequiredService<AuthService>();
            var session = auth.Authenticate(ctx.HttpContext);
            return session is null ? Results.Unauthorized() : !session.IsAdmin ? Results.StatusCode(403) : await next(ctx);
        });

    /// <summary>The authenticated session; only valid behind <see cref="RequireJellyfinAuth"/>.</summary>
    public static AuthSession Session(this HttpContext context) =>
        context.RequestServices.GetRequiredService<AuthService>().Authenticate(context) ?? throw new InvalidOperationException("not authenticated");
}
