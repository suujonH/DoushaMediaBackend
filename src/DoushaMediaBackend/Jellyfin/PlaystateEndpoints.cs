using System.Text.Json;
using DoushaMediaBackend.Auth;
using DoushaMediaBackend.Catalog;
using DoushaMediaBackend.State;

namespace DoushaMediaBackend.Jellyfin;

public static class PlaystateEndpoints
{
    // Same thresholds as Jellyfin's defaults (MinResumePct / MaxResumePct).
    private const double MinResumePct = 0.05;
    private const double MaxResumePct = 0.90;

    private enum Report { Start, Progress, Stop }

    public static void MapPlaystateEndpoints(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("").RequireJellyfinAuth();

        g.MapPost("/Sessions/Playing", (Delegate)((HttpContext ctx) => FromBody(ctx, Report.Start)));
        g.MapPost("/Sessions/Playing/Progress", (Delegate)((HttpContext ctx) => FromBody(ctx, Report.Progress)));
        g.MapPost("/Sessions/Playing/Stopped", (Delegate)((HttpContext ctx) => FromBody(ctx, Report.Stop)));
        g.MapPost("/Sessions/Playing/Ping", () => Results.NoContent());

        foreach (var prefix in new[] { "", "/Users/{userId}" })
        {
            g.MapPost(prefix + "/PlayingItems/{itemId}", (HttpContext ctx, string itemId) => FromQuery(ctx, itemId, Report.Start));
            g.MapPost(prefix + "/PlayingItems/{itemId}/Progress", (HttpContext ctx, string itemId) => FromQuery(ctx, itemId, Report.Progress));
            g.MapDelete(prefix + "/PlayingItems/{itemId}", (HttpContext ctx, string itemId) => FromQuery(ctx, itemId, Report.Stop));
        }

        g.MapPost("/UserPlayedItems/{itemId}", (HttpContext ctx, string itemId) => SetPlayed(ctx, null, itemId, true));
        g.MapDelete("/UserPlayedItems/{itemId}", (HttpContext ctx, string itemId) => SetPlayed(ctx, null, itemId, false));
        g.MapPost("/Users/{userId}/PlayedItems/{itemId}", (HttpContext ctx, string userId, string itemId) => SetPlayed(ctx, userId, itemId, true));
        g.MapDelete("/Users/{userId}/PlayedItems/{itemId}", (HttpContext ctx, string userId, string itemId) => SetPlayed(ctx, userId, itemId, false));

        g.MapPost("/UserFavoriteItems/{itemId}", (HttpContext ctx, string itemId) => SetFavorite(ctx, null, itemId, true));
        g.MapDelete("/UserFavoriteItems/{itemId}", (HttpContext ctx, string itemId) => SetFavorite(ctx, null, itemId, false));
        g.MapPost("/Users/{userId}/FavoriteItems/{itemId}", (HttpContext ctx, string userId, string itemId) => SetFavorite(ctx, userId, itemId, true));
        g.MapDelete("/Users/{userId}/FavoriteItems/{itemId}", (HttpContext ctx, string userId, string itemId) => SetFavorite(ctx, userId, itemId, false));

        g.MapGet("/UserItems/{itemId}/UserData", (HttpContext ctx, string itemId) => GetUserData(ctx, null, itemId));
        g.MapGet("/Users/{userId}/Items/{itemId}/UserData", (HttpContext ctx, string userId, string itemId) => GetUserData(ctx, userId, itemId));
        g.MapPost("/UserItems/{itemId}/UserData", (HttpContext ctx, string itemId) => UpdateUserData(ctx, null, itemId));
        g.MapPost("/Users/{userId}/Items/{itemId}/UserData", (HttpContext ctx, string userId, string itemId) => UpdateUserData(ctx, userId, itemId));
        g.MapPost("/UserItems/{itemId}/Rating", (HttpContext ctx, string itemId) => GetUserData(ctx, null, itemId));
        g.MapDelete("/UserItems/{itemId}/Rating", (HttpContext ctx, string itemId) => GetUserData(ctx, null, itemId));

        g.MapGet("/DisplayPreferences/{prefId}", (HttpContext ctx, string prefId) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            var client = ctx.Request.Query["client"].ToString();
            var json = state.GetDisplayPreferences(ctx.EffectiveUserId(), prefId, client);

            // Defaults first, then whatever the client saved, so every field the SDKs require is present.
            var result = new System.Text.Json.Nodes.JsonObject
            {
                ["Id"] = prefId,
                ["SortBy"] = "SortName",
                ["RememberIndexing"] = false,
                ["PrimaryImageHeight"] = 250,
                ["PrimaryImageWidth"] = 250,
                ["CustomPrefs"] = new System.Text.Json.Nodes.JsonObject(),
                ["ScrollDirection"] = "Horizontal",
                ["ShowBackdrop"] = true,
                ["RememberSorting"] = false,
                ["SortOrder"] = "Ascending",
                ["ShowSidebar"] = false,
                ["Client"] = client,
            };
            if (json is not null && System.Text.Json.Nodes.JsonNode.Parse(json) is System.Text.Json.Nodes.JsonObject saved)
            {
                foreach (var (key, value) in saved.ToList())
                {
                    if (value is not null)
                    {
                        saved.Remove(key);
                        result[key] = value;
                    }
                }
            }

            return Results.Text(result.ToJsonString(), "application/json");
        });

        g.MapPost("/DisplayPreferences/{prefId}", async (HttpContext ctx, string prefId) =>
        {
            var state = ctx.RequestServices.GetRequiredService<StateStore>();
            using var doc = await Json.BodyAsync(ctx.Request);
            state.SetDisplayPreferences(ctx.EffectiveUserId(), prefId, ctx.Request.Query["client"].ToString(), PascalCaseTopLevel(doc.RootElement));
            return Results.NoContent();
        });
    }

    // Clients post camelCase or PascalCase; store PascalCase so the GET answers like Jellyfin.
    private static string PascalCaseTopLevel(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object)
        {
            return "{}";
        }

        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            foreach (var p in root.EnumerateObject())
            {
                writer.WritePropertyName(p.Name.Length == 0 ? p.Name : char.ToUpperInvariant(p.Name[0]) + p.Name[1..]);
                p.Value.WriteTo(writer);
            }

            writer.WriteEndObject();
        }

        return System.Text.Encoding.UTF8.GetString(stream.ToArray());
    }

    private static async Task<IResult> FromBody(HttpContext ctx, Report report)
    {
        using var doc = await Json.BodyAsync(ctx.Request);
        var root = doc.RootElement;
        var itemId = Json.Str(root, "ItemId");
        Record(ctx, itemId, Json.Long(root, "PositionTicks"), report);
        return Results.NoContent();
    }

    private static IResult FromQuery(HttpContext ctx, string itemId, Report report)
    {
        Record(ctx, itemId, Q.Long(ctx.Request.Query, "PositionTicks"), report);
        return Results.NoContent();
    }

    private static void Record(HttpContext ctx, string? itemId, long? positionTicks, Report report)
    {
        var view = ctx.View();
        var item = view.FindItem(itemId);
        if (item?.Media is not { } media)
        {
            return;
        }

        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        ctx.RequestServices.GetRequiredService<StateStore>().UpdateUserData(view.UserId, [item.Id], data =>
        {
            data.LastPlayedAt = now;
            if (positionTicks is not { } pos || report == Report.Start)
            {
                return;
            }

            var pct = media.RunTimeTicks > 0 ? (double)pos / media.RunTimeTicks : 0;
            if (report == Report.Stop)
            {
                if (pct >= MaxResumePct)
                {
                    data.Played = true;
                    data.PlayCount++;
                    data.PlaybackPositionTicks = 0;
                }
                else
                {
                    data.PlaybackPositionTicks = pct < MinResumePct ? 0 : pos;
                }
            }
            else
            {
                data.PlaybackPositionTicks = pos;
            }
        });
    }

    private static IEnumerable<Guid> Targets(CatalogItem item) =>
        item.IsFolder ? UserView.PlayableDescendants(item).Select(d => d.Id).Prepend(item.Id) : [item.Id];

    private static IResult SetPlayed(HttpContext ctx, string? userId, string itemId, bool played)
    {
        var view = ctx.View(userId);
        var item = view.FindItem(itemId);
        if (item is null)
        {
            return Results.NotFound();
        }

        var datePlayed = Q.Get(ctx.Request.Query, "DatePlayed") is { } dp && DateTimeOffset.TryParse(dp, out var d)
            ? d.ToUnixTimeMilliseconds()
            : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        ctx.RequestServices.GetRequiredService<StateStore>().UpdateUserData(view.UserId, Targets(item), data =>
        {
            if (played && !data.Played)
            {
                data.PlayCount++;
                data.LastPlayedAt = datePlayed;
            }

            data.Played = played;
            data.PlaybackPositionTicks = 0;
        });

        return Results.Ok(ItemMapper.UserData(item, ctx.View(userId)));
    }

    private static IResult SetFavorite(HttpContext ctx, string? userId, string itemId, bool favorite)
    {
        var view = ctx.View(userId);
        var item = view.FindItem(itemId);
        if (item is null)
        {
            return Results.NotFound();
        }

        ctx.RequestServices.GetRequiredService<StateStore>().UpdateUserData(view.UserId, [item.Id], data => data.IsFavorite = favorite);
        return Results.Ok(ItemMapper.UserData(item, ctx.View(userId)));
    }

    private static IResult GetUserData(HttpContext ctx, string? userId, string itemId)
    {
        var view = ctx.View(userId);
        var item = view.FindItem(itemId);
        return item is null ? Results.NotFound() : Results.Ok(ItemMapper.UserData(item, view));
    }

    private static async Task<IResult> UpdateUserData(HttpContext ctx, string? userId, string itemId)
    {
        var view = ctx.View(userId);
        var item = view.FindItem(itemId);
        if (item is null)
        {
            return Results.NotFound();
        }

        using var doc = await Json.BodyAsync(ctx.Request);
        var root = doc.RootElement;
        var played = Json.Bool(root, "Played");
        var favorite = Json.Bool(root, "IsFavorite");
        var position = Json.Long(root, "PlaybackPositionTicks");
        var playCount = Json.Long(root, "PlayCount");
        var lastPlayed = Json.Str(root, "LastPlayedDate") is { } lp && DateTimeOffset.TryParse(lp, out var d) ? d.ToUnixTimeMilliseconds() : (long?)null;

        var state = ctx.RequestServices.GetRequiredService<StateStore>();
        state.UpdateUserData(view.UserId, played is null ? [item.Id] : Targets(item), data =>
        {
            if (data.ItemId == item.Id)
            {
                data.IsFavorite = favorite ?? data.IsFavorite;
                data.PlaybackPositionTicks = position ?? data.PlaybackPositionTicks;
                data.PlayCount = (int?)playCount ?? data.PlayCount;
                data.LastPlayedAt = lastPlayed ?? data.LastPlayedAt;
            }

            if (played is { } p)
            {
                data.Played = p;
            }
        });

        return Results.Ok(ItemMapper.UserData(item, ctx.View(userId)));
    }
}
