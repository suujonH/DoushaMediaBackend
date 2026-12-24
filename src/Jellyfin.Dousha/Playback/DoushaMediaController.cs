using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Api.Extensions;
using Jellyfin.Dousha.Access;
using Jellyfin.Dousha.Storage;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Dousha.Playback;

/// <summary>Media playlists and files of uploaded items.</summary>
[ApiController]
[Authorize]
[Route("Videos/{itemId}/dousha")]
public sealed class DoushaMediaController : ControllerBase
{
    private readonly IDoushaConfigStore _config;
    private readonly IMediaIndex _index;
    private readonly ILibraryManager _library;
    private readonly IUserManager _users;
    private readonly PlaylistCache _playlists;
    private readonly AccessRevoker _revoker;
    private readonly WorkerGrants _grants;

    public DoushaMediaController(
        IDoushaConfigStore config,
        IMediaIndex index,
        ILibraryManager library,
        IUserManager users,
        PlaylistCache playlists,
        AccessRevoker revoker,
        WorkerGrants grants)
    {
        _config = config;
        _index = index;
        _library = library;
        _users = users;
        _playlists = playlists;
        _revoker = revoker;
        _grants = grants;
    }

    [HttpGet("video/{rung}.m3u8")]
    [HttpHead("video/{rung}.m3u8")]
    public Task<IActionResult> Video(Guid itemId, string rung, CancellationToken cancellationToken)
        => Playlist(itemId, m => m.Video.FirstOrDefault(v => v.Id == rung)?.PlaylistKey, cancellationToken);

    [HttpGet("audio/{n:int}.m3u8")]
    [HttpHead("audio/{n:int}.m3u8")]
    public Task<IActionResult> Audio(Guid itemId, int n, CancellationToken cancellationToken)
        => Playlist(itemId, m => m.Audio.FirstOrDefault(a => a.TrackIndex == n)?.PlaylistKey, cancellationToken);

    [HttpGet("media/{**file}")]
    [HttpHead("media/{**file}")]
    public async Task<IActionResult> Media(Guid itemId, string file, CancellationToken cancellationToken)
    {
        var epoch = _revoker.Epoch;
        if (Find(itemId) is not { } media)
        {
            return NotFound();
        }

        // Only the files the manifest names are ever signed.
        var key = media.Prefix + file;
        if (!media.Video.Select(v => v.Key).Concat(media.Audio.Select(a => a.Key)).Concat(media.Subtitles.Select(s => s.Key)).Contains(key, StringComparer.Ordinal))
        {
            return NotFound();
        }

        if (_config.Current.Find(media.StorageId) is not { } storage)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable);
        }

        return storage.Access == StorageAccess.Worker
            ? await ToWorker(storage, media, key, epoch, cancellationToken).ConfigureAwait(false)
            : NoStoreRedirect(ObjectUrls.Presign(storage, key, HttpMethods.IsHead(Request.Method) ? "HEAD" : "GET", DateTimeOffset.UtcNow));
    }

    private MediaEntry? Find(Guid itemId)
        => _index.Find(itemId) is { } media && ItemAccess.Visible(_library, _users, User, User.GetUserId(), itemId) is not null
            ? media
            : null;

    private async Task<IActionResult> Playlist(Guid itemId, Func<MediaEntry, string?> keyOf, CancellationToken cancellationToken)
    {
        var epoch = _revoker.Epoch;
        if (Find(itemId) is not { } media || keyOf(media) is not { } key)
        {
            return NotFound();
        }

        if (_config.Current.Find(media.StorageId) is not { } storage)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable);
        }

        if (storage.Access == StorageAccess.Worker)
        {
            return await ToWorker(storage, media, key, epoch, cancellationToken).ConfigureAwait(false);
        }

        var text = await _playlists.GetAsync(storage, key, cancellationToken).ConfigureAwait(false);
        if (text is null)
        {
            return NotFound();
        }

        var apiKey = "?ApiKey=" + Uri.EscapeDataString(User.GetToken() ?? string.Empty);
        var rewritten = HlsPlaylists.RewriteMedia(
            text,
            key,
            k => k.StartsWith(media.Prefix, StringComparison.Ordinal) ? "../media/" + ObjectUrls.EncodeKey(k[media.Prefix.Length..]) + apiKey : string.Empty);
        Response.Headers.CacheControl = "private, max-age=600";
        return Content(rewritten, "application/vnd.apple.mpegurl");
    }

    private async Task<IActionResult> ToWorker(StorageConfig storage, MediaEntry media, string key, long epoch, CancellationToken cancellationToken)
    {
        if (_config.Current.Worker is not { } worker)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable);
        }

        var ticket = await _grants.BeforeRedirectAsync(worker, User.GetToken() ?? string.Empty, User.GetUserId(), storage.Id, media.Prefix, epoch, cancellationToken).ConfigureAwait(false);
        return NoStoreRedirect(ObjectUrls.WorkerMedia(worker, ticket, storage.Id, key));
    }

    private RedirectResult NoStoreRedirect(string url)
    {
        Response.Headers.CacheControl = "no-store";
        return Redirect(url);
    }
}
