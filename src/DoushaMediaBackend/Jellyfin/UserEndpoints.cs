using DoushaMediaBackend.Auth;
using DoushaMediaBackend.State;

namespace DoushaMediaBackend.Jellyfin;

public static class UserEndpoints
{
    public static void MapUserEndpoints(this IEndpointRouteBuilder app)
    {
        app.MapPost("/Users/AuthenticateByName", async (HttpContext ctx) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            using var doc = await Json.BodyAsync(ctx.Request);
            var name = Json.Str(doc.RootElement, "Username");
            var password = Json.Str(doc.RootElement, "Pw") ?? Json.Str(doc.RootElement, "Password");
            var user = string.IsNullOrEmpty(name) ? null : state.GetUserByName(name.Trim());
            if (user is null || !StateStore.VerifyPassword(user, password))
            {
                return Results.Unauthorized();
            }

            var client = AuthService.ParseClient(ctx.Request);
            var token = state.CreateToken(user.Id, client.DeviceId, client.Device, client.Client, client.Version);
            user = state.GetUser(user.Id)!;
            return Results.Ok(new AuthenticationResult
            {
                User = JellyfinContext.ToDto(user, state, ctx.Options()),
                SessionInfo = JellyfinContext.ToSessionDto(token, user, client, state),
                AccessToken = token.Token,
                ServerId = state.ServerId,
            });
        });

        app.MapGet("/Users/Public", (HttpContext ctx) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            return state.GetUsers().Select(u => JellyfinContext.ToDto(u, state, ctx.Options())).ToList();
        });

        var users = app.MapGroup("").RequireJellyfinAuth();

        users.MapGet("/Users/Me", (HttpContext ctx) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            var session = ctx.Session();
            return Results.Ok(JellyfinContext.ToDto(session.User, state, ctx.Options()));
        });

        users.MapGet("/Users", (HttpContext ctx) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            var session = ctx.Session();
            var list = session.IsAdmin ? state.GetUsers() : [session.User];
            return list.Select(u => JellyfinContext.ToDto(u, state, ctx.Options())).ToList();
        });

        users.MapGet("/Users/{userId}", (HttpContext ctx, string userId) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            var session = ctx.Session();
            var id = Ids.Parse(userId);
            if (id is null || (id != session.UserId && !session.IsAdmin))
            {
                return Results.NotFound();
            }

            var user = state.GetUser(id.Value);
            return user is null ? Results.NotFound() : Results.Ok(JellyfinContext.ToDto(user, state, ctx.Options()));
        });

        // Change own password (new and old route forms).
        async Task<IResult> ChangePassword(HttpContext ctx, string? userId)
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            var session = ctx.Session();
            var targetId = Ids.Parse(userId) ?? session.UserId;
            if (targetId != session.UserId && !session.IsAdmin)
            {
                return Results.StatusCode(403);
            }

            var target = state.GetUser(targetId);
            if (target is null)
            {
                return Results.NotFound();
            }

            using var doc = await Json.BodyAsync(ctx.Request);
            var current = Json.Str(doc.RootElement, "CurrentPw") ?? Json.Str(doc.RootElement, "CurrentPassword");
            var next = Json.Str(doc.RootElement, "NewPw");
            if (!session.IsAdmin && !StateStore.VerifyPassword(target, current))
            {
                return Results.StatusCode(403);
            }

            state.SetPassword(targetId, next);
            return Results.NoContent();
        }

        users.MapPost("/Users/Password", (Delegate)((HttpContext ctx) => ChangePassword(ctx, null)));
        users.MapPost("/Users/{userId}/Password", (HttpContext ctx, string userId) => ChangePassword(ctx, userId));

        // Users have no images; clients fall back to initials.
        app.MapGet("/Users/{userId}/Images/{type}", () => Results.NotFound());
        app.MapGet("/UserImage", () => Results.NotFound());

        users.MapPost("/Sessions/Logout", (HttpContext ctx) =>
        {
            var session = ctx.Session();
            if (session.TokenRecord is { } t)
            {
                ctx.RequestServices.GetRequiredService<StateStore>().DeleteToken(t.Token);
            }

            return Results.NoContent();
        });

        users.MapGet("/Sessions", (HttpContext ctx) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            var session = ctx.Session();
            var all = state.GetUsers().ToDictionary(u => u.Id);
            return state.GetTokens(session.IsAdmin ? null : session.UserId)
                .Where(t => all.ContainsKey(t.UserId))
                .Select(t => JellyfinContext.ToSessionDto(t, all[t.UserId], session.Client, state))
                .ToList();
        });

        users.MapPost("/Sessions/Capabilities", () => Results.NoContent());
        users.MapPost("/Sessions/Capabilities/Full", () => Results.NoContent());
    }
}
