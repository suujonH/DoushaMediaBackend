using System;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Dousha.Sync;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Playlists;
using MediaBrowser.Controller.Session;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Dousha.Users;

/// <summary>/admin/v1/users: user management for the manager.</summary>
[Route("admin/v1/users")]
public sealed class UsersController : ManagerApiController
{
    private const string NameTaken = "用户名已存在";
    private const string LastAdmin = "至少保留一个管理员";

    private readonly IUserManager _users;
    private readonly ISessionManager _sessions;
    private readonly IPlaylistManager _playlists;

    public UsersController(IUserManager users, ISessionManager sessions, IPlaylistManager playlists)
    {
        _users = users;
        _sessions = sessions;
        _playlists = playlists;
    }

    [HttpGet]
    public ActionResult List()
        => Answer(new
        {
            users = _users.GetUsers()
                .OrderBy(u => u.Username, StringComparer.OrdinalIgnoreCase)
                .Select(u => new
                {
                    id = u.Id.ToString("N"),
                    name = u.Username,
                    isAdmin = IsAdmin(u),
                    hasPassword = !string.IsNullOrEmpty(u.Password),
                    lastLoginAt = u.LastLoginDate is { } date ? new DateTimeOffset(DateTime.SpecifyKind(date, DateTimeKind.Utc)).ToUnixTimeMilliseconds() : (long?)null
                })
                .ToList()
        });

    [HttpPost]
    public async Task<ActionResult> Create()
    {
        using var document = await ReadBody().ConfigureAwait(false);
        var body = document.RootElement;
        var name = ValidName(OptionalString(body, "name") ?? string.Empty);
        var password = OptionalString(body, "password");
        var isAdmin = OptionalBool(body, "isAdmin") ?? false;
        if (_users.GetUserByName(name) is not null)
        {
            throw new SyncException(409, NameTaken);
        }

        var user = await _users.CreateUserAsync(name).ConfigureAwait(false);
        if (!string.IsNullOrEmpty(password))
        {
            await _users.ChangePassword(user.Id, password).ConfigureAwait(false);
        }

        await SetPermissions(user.Id, u =>
        {
            u.SetPermission(PermissionKind.EnableAllFolders, true);
            u.SetPermission(PermissionKind.IsAdministrator, isAdmin);
        }).ConfigureAwait(false);
        return Answer(new { id = user.Id.ToString("N") });
    }

    [HttpPut("{id}")]
    public async Task<ActionResult> Update([FromRoute] string id)
    {
        var user = Find(id);
        using var document = await ReadBody().ConfigureAwait(false);
        var body = document.RootElement;
        var name = OptionalString(body, "name");
        name = name is null ? null : ValidName(name);
        var password = OptionalString(body, "password");
        var isAdmin = OptionalBool(body, "isAdmin");

        if (name is not null && _users.GetUserByName(name) is { } other && !other.Id.Equals(user.Id))
        {
            throw new SyncException(409, NameTaken);
        }

        if (isAdmin == false && IsAdmin(user) && AdminCount() <= 1)
        {
            throw new SyncException(409, LastAdmin);
        }

        // The password goes first: it is the change Jellyfin can refuse (an administrator needs one).
        if (password is not null)
        {
            await _users.ChangePassword(user.Id, password).ConfigureAwait(false);
            await _sessions.RevokeUserTokens(user.Id, string.Empty).ConfigureAwait(false);
        }

        if (name is not null && !string.Equals(name, user.Username, StringComparison.Ordinal))
        {
            await _users.RenameUser(user.Id, user.Username, name).ConfigureAwait(false);
        }

        if (isAdmin is { } admin && admin != IsAdmin(user))
        {
            await SetPermissions(user.Id, u => u.SetPermission(PermissionKind.IsAdministrator, admin)).ConfigureAwait(false);
        }

        return Answer(new { });
    }

    [HttpDelete("{id}")]
    public async Task<ActionResult> Delete([FromRoute] string id)
    {
        var user = Find(id);
        if (IsAdmin(user) && AdminCount() <= 1)
        {
            throw new SyncException(409, LastAdmin);
        }

        // Jellyfin keeps at least one user.
        if (_users.GetUsers().Count() <= 1)
        {
            throw new SyncException(409, "至少保留一个用户");
        }

        await _sessions.RevokeUserTokens(user.Id, string.Empty).ConfigureAwait(false);
        await _playlists.RemovePlaylistsAsync(user.Id).ConfigureAwait(false);
        await _users.DeleteUserAsync(user.Id).ConfigureAwait(false);
        return Answer(new { });
    }

    private static bool IsAdmin(User user)
        => user.HasPermission(PermissionKind.IsAdministrator);

    private static string ValidName(string name)
        => name.Trim() is { Length: > 0 } trimmed ? trimmed : throw SyncException.BadRequest("用户名不能为空");

    private static bool? OptionalBool(JsonElement body, string name)
    {
        if (!body.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        return value.ValueKind is JsonValueKind.True or JsonValueKind.False ? value.GetBoolean() : throw SyncException.BadRequest($"{name} 格式错误");
    }

    private int AdminCount() => _users.GetUsers().Count(IsAdmin);

    private User Find(string id)
        => (Guid.TryParse(id, out var guid) && !guid.Equals(Guid.Empty) ? _users.GetUserById(guid) : null)
            ?? throw new SyncException(404, "用户不存在");

    private async Task SetPermissions(Guid id, Action<User> change)
    {
        var user = _users.GetUserById(id)!;
        change(user);
        await _users.UpdateUserAsync(user).ConfigureAwait(false);
    }
}
