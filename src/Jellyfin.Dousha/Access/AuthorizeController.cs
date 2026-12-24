using System;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Data.Queries;
using Jellyfin.Database.Implementations.Enums;
using MediaBrowser.Controller.Devices;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Security;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Dousha.Access;

public sealed record AuthorizeRequest(string? Ticket, string? StorageId, string? Prefix);

public sealed record AuthorizeResponse(long ExpiresAt);

/// <summary>The Worker asks whether a ticket may still read a prefix.</summary>
[ApiController]
[AllowAnonymous]
[Route("dousha/v1/authorize")]
public sealed class AuthorizeController : ControllerBase
{
    private static readonly JsonSerializerOptions _json = new(JsonSerializerDefaults.Web);

    private readonly IDoushaConfigStore _config;
    private readonly IMediaIndex _index;
    private readonly TicketStore _tickets;
    private readonly AccessRevoker _revoker;
    private readonly WorkerGrants _grants;
    private readonly IDeviceManager _devices;
    private readonly IUserManager _users;
    private readonly ILibraryManager _library;
    private readonly IAuthenticationManager _keys;

    public AuthorizeController(
        IDoushaConfigStore config,
        IMediaIndex index,
        TicketStore tickets,
        AccessRevoker revoker,
        WorkerGrants grants,
        IDeviceManager devices,
        IUserManager users,
        ILibraryManager library,
        IAuthenticationManager keys)
    {
        _config = config;
        _index = index;
        _tickets = tickets;
        _revoker = revoker;
        _grants = grants;
        _devices = devices;
        _users = users;
        _library = library;
        _keys = keys;
    }

    [HttpPost]
    public async Task<IActionResult> Authorize([FromBody] AuthorizeRequest request, CancellationToken cancellationToken)
    {
        var worker = _config.Current.Worker;
        if (worker is null || !HasSecret(worker.Secret))
        {
            return StatusCode(StatusCodes.Status401Unauthorized);
        }

        if (request.Ticket is not { } ticket || request.StorageId is not { } storageId || request.Prefix is not { } prefix
            || _tickets.Find(ticket) is not { } row
            || TicketStore.TicketFor(worker.Secret, row.AccessToken) != ticket)
        {
            return NotFound();
        }

        var epoch = _revoker.Epoch;
        var status = await CheckAsync(row, storageId, prefix).ConfigureAwait(false);
        if (status != StatusCodes.Status200OK)
        {
            return StatusCode(status);
        }

        long expiresAt;
        try
        {
            expiresAt = await _grants.WriteAsync(worker, ticket, row.UserId, storageId, prefix, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is HttpRequestException || (ex is OperationCanceledException && !cancellationToken.IsCancellationRequested))
        {
            return StatusCode(StatusCodes.Status502BadGateway);
        }

        // A revoke may have passed while the grant was being written.
        if (!_revoker.Remember(ticket, storageId, prefix, epoch))
        {
            status = await CheckAsync(row, storageId, prefix).ConfigureAwait(false);
            if (status != StatusCodes.Status200OK)
            {
                _revoker.RevokeTicket(ticket);
                return StatusCode(status);
            }
        }

        // The Worker expects camelCase, whatever Jellyfin formats by default.
        return new JsonResult(new AuthorizeResponse(expiresAt), _json);
    }

    private bool HasSecret(string secret)
    {
        const string Scheme = "Bearer ";
        var header = Request.Headers.Authorization.ToString();
        if (string.IsNullOrEmpty(secret) || !header.StartsWith(Scheme, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        return CryptographicOperations.FixedTimeEquals(
            SHA256.HashData(Encoding.UTF8.GetBytes(header[Scheme.Length..])),
            SHA256.HashData(Encoding.UTF8.GetBytes(secret)));
    }

    private async Task<int> CheckAsync(TicketRow row, string storageId, string prefix)
    {
        Jellyfin.Database.Implementations.Entities.User? user = null;
        if (row.UserId.Equals(Guid.Empty))
        {
            var keys = await _keys.GetApiKeys().ConfigureAwait(false);
            if (!keys.Any(k => string.Equals(k.AccessToken, row.AccessToken, StringComparison.Ordinal)))
            {
                return StatusCodes.Status401Unauthorized;
            }
        }
        else
        {
            var device = _devices.GetDevices(new DeviceQuery { AccessToken = row.AccessToken }).Items
                .FirstOrDefault(d => d.UserId.Equals(row.UserId));
            user = _users.GetUserById(row.UserId);
            if (device is null || user is null)
            {
                return StatusCodes.Status401Unauthorized;
            }

            if (user.HasPermission(PermissionKind.IsDisabled)
                || (!user.HasPermission(PermissionKind.IsAdministrator) && !user.IsParentalScheduleAllowed())
                || !_devices.CanAccessDevice(user, device.DeviceId))
            {
                return StatusCodes.Status403Forbidden;
            }
        }

        if (_config.Current.Find(storageId) is not { Access: StorageAccess.Worker })
        {
            return StatusCodes.Status404NotFound;
        }

        var items = _index.ItemsAt(storageId, prefix);
        if (items.Count == 0)
        {
            return StatusCodes.Status404NotFound;
        }

        return items.Any(id => _library.GetItemById<BaseItem>(id, user) is not null)
            ? StatusCodes.Status200OK
            : StatusCodes.Status403Forbidden;
    }
}
