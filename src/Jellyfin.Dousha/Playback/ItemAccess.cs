using System;
using System.Security.Claims;
using Jellyfin.Api.Extensions;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;

namespace Jellyfin.Dousha.Playback;

/// <summary>Item lookup limited to what the caller may see.</summary>
public static class ItemAccess
{
    /// <summary>The item when visible to this user id; an empty id passes only for server API keys.</summary>
    public static BaseItem? Visible(ILibraryManager library, IUserManager users, ClaimsPrincipal principal, Guid userId, Guid itemId)
    {
        if (userId.Equals(Guid.Empty))
        {
            return principal.GetIsApiKey() ? library.GetItemById<BaseItem>(itemId, (Jellyfin.Database.Implementations.Entities.User?)null) : null;
        }

        var user = users.GetUserById(userId);
        return user is null ? null : library.GetItemById<BaseItem>(itemId, user);
    }
}
