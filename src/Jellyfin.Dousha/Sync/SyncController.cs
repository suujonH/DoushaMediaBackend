using System;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Dousha.Sync;

/// <summary>/sync/v1: the contract with the manager. Nothing is ever changed remotely.</summary>
[Route("sync/v1")]
[DisableRequestSizeLimit]
public sealed class SyncController : ManagerApiController
{
    private readonly SyncStore _store;
    private readonly ConfigStore _config;

    public SyncController(SyncStore store, ConfigStore config)
    {
        _store = store;
        _config = config;
    }

    [HttpPost("lease")]
    public async Task<ActionResult> Lease()
    {
        using var document = await ReadBody().ConfigureAwait(false);
        var body = document.RootElement;
        var centerId = OptionalString(body, "centerId");
        if (centerId is null || centerId.Length is < 1 or > 200)
        {
            throw SyncException.BadRequest("centerId 格式错误");
        }

        var (token, expiresAt, appliedSeq, schemaVersion) = _store.AcquireLease(centerId, OptionalString(body, "token"));
        return Answer(new { token, expiresAt, appliedSeq, schemaVersion });
    }

    [HttpPost("push")]
    public async Task<ActionResult> Push()
    {
        using var document = await ReadBody().ConfigureAwait(false);
        var body = document.RootElement;
        RequireLease(body);
        var (ok, appliedSeq) = _store.Push(Number(body, "baseSeq"), Number(body, "upToSeq"), Property(body, "changes"));
        return Answer(new { appliedSeq }, ok ? 200 : 412);
    }

    [HttpPost("snapshot")]
    public async Task<ActionResult> Snapshot()
    {
        using var document = await ReadBody().ConfigureAwait(false);
        var body = document.RootElement;
        RequireLease(body);
        var last = Property(body, "last");
        if (last.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            throw SyncException.BadRequest("last 格式错误");
        }

        var appliedSeq = _store.Snapshot(Number(body, "part"), last.GetBoolean(), Number(body, "upToSeq"), Property(body, "tables"));
        return Answer(new { appliedSeq });
    }

    [HttpGet("remote-changes")]
    public ActionResult RemoteChanges([FromQuery] string? token, [FromQuery] string? after)
    {
        _store.RequireLease(token);
        long seq = 0;
        if (after is not null && !long.TryParse(after, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out seq))
        {
            throw SyncException.BadRequest("after 格式错误");
        }

        return Answer(new { changes = Array.Empty<object>(), lastSeq = seq });
    }

    [HttpPost("ack")]
    public async Task<ActionResult> Ack()
    {
        using var document = await ReadBody().ConfigureAwait(false);
        RequireLease(document.RootElement);
        Number(document.RootElement, "seq");
        return Answer(new { });
    }

    [HttpPut("config")]
    public async Task<ActionResult> Config()
    {
        using var document = await ReadBody().ConfigureAwait(false);
        RequireLease(document.RootElement);
        _config.Save(ConfigStore.Parse(document.RootElement));
        return Answer(new { });
    }

    private static JsonElement Property(JsonElement body, string name)
        => body.TryGetProperty(name, out var value) ? value : default;

    private static long Number(JsonElement body, string name)
    {
        var value = Property(body, name);
        return value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var number) && number >= 0
            ? number
            : throw SyncException.BadRequest($"{name} 格式错误");
    }

    private void RequireLease(JsonElement body)
    {
        var token = Property(body, "token");
        _store.RequireLease(token.ValueKind == JsonValueKind.String ? token.GetString() : null);
    }
}
