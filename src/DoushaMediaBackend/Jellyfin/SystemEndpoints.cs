using System.Text.Json;
using DoushaMediaBackend.Auth;
using DoushaMediaBackend.State;

namespace DoushaMediaBackend.Jellyfin;

public static class SystemEndpoints
{
    public static void MapSystemEndpoints(this IEndpointRouteBuilder app)
    {
        object PublicInfo(HttpContext ctx)
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            return new
            {
                LocalAddress = $"{ctx.Request.Scheme}://{ctx.Request.Host}",
                ServerName = ctx.Options().ServerName,
                Version = JellyfinContext.ServerVersion,
                ProductName = "Jellyfin Server",
                OperatingSystem = "Linux",
                Id = state.ServerId,
                StartupWizardCompleted = state.HasAdmin(),
            };
        }

        app.MapGet("/System/Info/Public", PublicInfo);

        app.MapGet("/System/Info", (HttpContext ctx) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            return new
            {
                LocalAddress = $"{ctx.Request.Scheme}://{ctx.Request.Host}",
                ServerName = ctx.Options().ServerName,
                Version = JellyfinContext.ServerVersion,
                ProductName = "Jellyfin Server",
                OperatingSystem = "Linux",
                OperatingSystemDisplayName = "Linux",
                Id = state.ServerId,
                StartupWizardCompleted = state.HasAdmin(),
                PackageName = "dousha",
                HasPendingRestart = false,
                IsShuttingDown = false,
                SupportsLibraryMonitor = false,
                WebSocketPortNumber = ctx.Connection.LocalPort,
                CompletedInstallations = Array.Empty<object>(),
                CanSelfRestart = false,
                CanLaunchWebBrowser = false,
                HasUpdateAvailable = false,
                TranscodingTempPath = "",
                CastReceiverApplications = Array.Empty<object>(),
                LogPath = "",
                InternalMetadataPath = "",
                CachePath = "",
                ProgramDataPath = "",
                ItemsByNamePath = "",
                WebPath = "",
                EncoderLocation = "NotFound",
                SystemArchitecture = System.Runtime.InteropServices.RuntimeInformation.OSArchitecture.ToString(),
            };
        }).RequireJellyfinAuth();

        app.MapMethods("/System/Ping", ["GET", "POST"], () => Results.Text("\"Jellyfin Server\"", "application/json"));

        app.MapGet("/System/Endpoint", (HttpContext ctx) => new { IsLocal = ctx.Connection.RemoteIpAddress is { } ip && System.Net.IPAddress.IsLoopback(ip), IsInNetwork = true })
            .RequireJellyfinAuth();

        app.MapGet("/Branding/Configuration", () => new { LoginDisclaimer = "", CustomCss = "", SplashscreenEnabled = false });
        app.MapGet("/Branding/Css", () => Results.Text("", "text/css"));
        app.MapGet("/Branding/Css.css", () => Results.Text("", "text/css"));
        app.MapGet("/QuickConnect/Enabled", () => false);

        // Localization data used by client settings screens.
        app.MapGet("/Localization/Cultures", () => new[]
        {
            new { Name = "Chinese (Simplified)", DisplayName = "Chinese (Simplified)", TwoLetterISOLanguageName = "zh", ThreeLetterISOLanguageName = "chi", ThreeLetterISOLanguageNames = new[] { "chi", "zho" } },
            new { Name = "English", DisplayName = "English", TwoLetterISOLanguageName = "en", ThreeLetterISOLanguageName = "eng", ThreeLetterISOLanguageNames = new[] { "eng" } },
            new { Name = "Japanese", DisplayName = "Japanese", TwoLetterISOLanguageName = "ja", ThreeLetterISOLanguageName = "jpn", ThreeLetterISOLanguageNames = new[] { "jpn" } },
        });
        app.MapGet("/Localization/Countries", () => Array.Empty<object>());
        app.MapGet("/Localization/ParentalRatings", () => Array.Empty<object>());
        app.MapGet("/Localization/Options", () => new[]
        {
            new { Name = "中文（简体）", Value = "zh-CN" },
            new { Name = "English", Value = "en-US" },
        });

        // Admin-side endpoints that clients probe; this server has no plugins or dashboard.
        app.MapGet("/Plugins", () => Array.Empty<object>()).RequireJellyfinAuth();
        app.MapGet("/web/ConfigurationPages", () => Array.Empty<object>()).RequireJellyfinAuth();
        app.MapGet("/System/Configuration", () => new
        {
            EnableMetrics = false,
            UICulture = "zh-CN",
            ServerName = "DoushaMedia",
            MinResumePct = 5,
            MaxResumePct = 90,
            MinResumeDurationSeconds = 300,
            EnableFolderView = false,
            DisplaySpecialsWithinSeasons = true,
            EnableExternalContentInSuggestions = false,
            QuickConnectAvailable = false,
            CastReceiverApplications = Array.Empty<object>(),
        }).RequireJellyfinAuth();

        // Clients keep a WebSocket open for remote control; only keep-alives are answered.
        app.Map("/socket", async (HttpContext ctx) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest)
            {
                return Results.BadRequest();
            }

            if (ctx.RequestServices.GetRequiredService<AuthService>().Authenticate(ctx) is null)
            {
                return Results.Unauthorized();
            }

            using var socket = await ctx.WebSockets.AcceptWebSocketAsync();
            await SendAsync(socket, "{\"MessageType\":\"ForceKeepAlive\",\"Data\":60}", ctx.RequestAborted);
            var buffer = new byte[4096];
            try
            {
                while (socket.State == System.Net.WebSockets.WebSocketState.Open)
                {
                    var received = await socket.ReceiveAsync(buffer, ctx.RequestAborted);
                    if (received.MessageType == System.Net.WebSockets.WebSocketMessageType.Close)
                    {
                        await socket.CloseAsync(System.Net.WebSockets.WebSocketCloseStatus.NormalClosure, null, ctx.RequestAborted);
                        break;
                    }

                    if (System.Text.Encoding.UTF8.GetString(buffer, 0, received.Count).Contains("KeepAlive", StringComparison.Ordinal))
                    {
                        await SendAsync(socket, "{\"MessageType\":\"KeepAlive\"}", ctx.RequestAborted);
                    }
                }
            }
            catch (Exception ex) when (ex is OperationCanceledException or System.Net.WebSockets.WebSocketException)
            {
            }

            return Results.Empty;
        });

        MapStartup(app);
    }

    private static Task SendAsync(System.Net.WebSockets.WebSocket socket, string text, CancellationToken ct) =>
        socket.SendAsync(System.Text.Encoding.UTF8.GetBytes(text), System.Net.WebSockets.WebSocketMessageType.Text, true, ct);

    /// <summary>
    /// Minimal first-run wizard: only creating the first (admin) user does anything.
    /// </summary>
    private static void MapStartup(IEndpointRouteBuilder app)
    {
        app.MapGet("/Startup/Configuration", () => new { UICulture = "zh-CN", MetadataCountryCode = "CN", PreferredMetadataLanguage = "zh" });
        app.MapPost("/Startup/Configuration", () => Results.NoContent());
        app.MapPost("/Startup/RemoteAccess", () => Results.NoContent());
        app.MapPost("/Startup/Complete", () => Results.NoContent());

        app.MapGet("/Startup/User", (HttpContext ctx) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            if (state.HasAdmin())
            {
                return Results.StatusCode(403);
            }

            return Results.Ok(new { Name = ctx.Options().AdminUser, Password = "" });
        });

        app.MapPost("/Startup/User", async (HttpContext ctx) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            if (state.HasAdmin())
            {
                return Results.StatusCode(403);
            }

            using var doc = await Json.BodyAsync(ctx.Request);
            var name = Json.Str(doc.RootElement, "Name");
            var password = Json.Str(doc.RootElement, "Password");
            if (string.IsNullOrWhiteSpace(name))
            {
                return Results.BadRequest("Name is required");
            }

            state.CreateUser(name.Trim(), password, isAdmin: true);
            return Results.NoContent();
        });
    }
}

public static class Json
{
    /// <summary>Reads a string property case-insensitively (clients send PascalCase or camelCase).</summary>
    public static string? Str(JsonElement obj, string name) =>
        Prop(obj, name) is { ValueKind: JsonValueKind.String } v ? v.GetString() : null;

    public static long? Long(JsonElement obj, string name) => Prop(obj, name) switch
    {
        { ValueKind: JsonValueKind.Number } v => v.TryGetInt64(out var l) ? l : (long)v.GetDouble(),
        { ValueKind: JsonValueKind.String } v when long.TryParse(v.GetString(), out var l) => l,
        _ => null,
    };

    public static bool? Bool(JsonElement obj, string name) => Prop(obj, name) switch
    {
        { ValueKind: JsonValueKind.True } => true,
        { ValueKind: JsonValueKind.False } => false,
        _ => null,
    };

    public static JsonElement? Prop(JsonElement obj, string name)
    {
        if (obj.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        foreach (var p in obj.EnumerateObject())
        {
            if (string.Equals(p.Name, name, StringComparison.OrdinalIgnoreCase))
            {
                return p.Value;
            }
        }

        return null;
    }

    /// <summary>Parses the request body as JSON, or returns an empty object.</summary>
    public static async Task<JsonDocument> BodyAsync(HttpRequest request)
    {
        try
        {
            if (request.ContentLength is 0)
            {
                return JsonDocument.Parse("{}");
            }

            using var reader = new StreamReader(request.Body);
            var text = await reader.ReadToEndAsync();
            return JsonDocument.Parse(string.IsNullOrWhiteSpace(text) ? "{}" : text);
        }
        catch (JsonException)
        {
            return JsonDocument.Parse("{}");
        }
    }
}
