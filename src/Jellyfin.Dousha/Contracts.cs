using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Dousha;

public enum StorageAccess
{
    /// <summary>S3: this server signs the URLs.</summary>
    Backend,

    /// <summary>Cloudflare Worker: the Worker checks the grant and proxies the bucket.</summary>
    Worker
}

/// <summary>One storage pushed by the manager. Keys are set only for <see cref="StorageAccess.Backend"/>.</summary>
public sealed record StorageConfig(
    string Id,
    string Bucket,
    string Endpoint,
    string Region,
    bool UseHttp,
    bool ForcePathStyle,
    StorageAccess Access,
    int? HmacTtlSeconds,
    bool IsDefault,
    string? AccessKeyId,
    string? SecretAccessKey,
    string? SessionToken);

public sealed record WorkerConfig(string Url, string Secret);

public sealed record DoushaConfig(
    IReadOnlyList<StorageConfig> Storages,
    WorkerConfig? Worker,
    IReadOnlyDictionary<string, string?> LibraryImageStorages)
{
    public static readonly DoushaConfig Empty = new([], null, new Dictionary<string, string?>());

    /// <summary>The storage with this id; the default one when no id is given.</summary>
    public StorageConfig? Find(string? id)
    {
        foreach (var storage in Storages)
        {
            if (string.IsNullOrEmpty(id) ? storage.IsDefault : string.Equals(storage.Id, id, StringComparison.OrdinalIgnoreCase))
            {
                return storage;
            }
        }

        return null;
    }
}

public sealed record VideoRendition(string Id, string Codec, string Codecs, int Width, int Height, double FrameRate, long BitRate, long PeakBitRate, string Key, string PlaylistKey);

public sealed record AudioRendition(int TrackIndex, string Codec, string Codecs, int Channels, long BitRate, string? Language, string? Title, bool IsDefault, string Key, string PlaylistKey);

public sealed record SubtitleRendition(int TrackIndex, string Format, string? Language, string? Title, bool IsDefault, bool IsForced, string Key);

/// <summary>The uploaded HLS of a library item. Prefix is "media/&lt;dir&gt;/"; all keys are full keys below it.
/// Audio and subtitles are ordered by track. Jellyfin stream indexes: 0 = video, then audio in order, then subtitles in order.</summary>
public sealed record MediaEntry(
    Guid ItemId,
    string StorageId,
    string Prefix,
    long DurationMs,
    IReadOnlyList<VideoRendition> Video,
    IReadOnlyList<AudioRendition> Audio,
    IReadOnlyList<SubtitleRendition> Subtitles);

/// <summary>The pushed configuration (implemented in Sync).</summary>
public interface IDoushaConfigStore
{
    DoushaConfig Current { get; }

    event EventHandler? Changed;
}

/// <summary>Which Jellyfin item plays which upload (implemented in Library). Thread-safe, in memory.</summary>
public interface IMediaIndex
{
    MediaEntry? Find(Guid itemId);

    /// <summary>Items whose media lies under this prefix.</summary>
    IReadOnlyList<Guid> ItemsAt(string storageId, string prefix);
}

/// <summary>Reads objects for the server itself (implemented in Storage): from S3, or through the Worker's admin route.</summary>
public interface IObjectReader
{
    /// <summary>The object, or null when it does not exist. Other failures throw.</summary>
    Task<Stream?> OpenAsync(StorageConfig storage, string key, CancellationToken cancellationToken);
}

/// <summary>Withdraws grants kept by the Worker (implemented in Access). Calls return at once; the work is stored and retried.</summary>
public interface IAccessRevoker
{
    void RevokeUser(Guid userId);

    void RevokePrefix(string storageId, string prefix);

    void RevokeAll();
}
