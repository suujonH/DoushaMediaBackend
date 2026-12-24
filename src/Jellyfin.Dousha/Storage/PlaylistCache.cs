using System.Collections.Concurrent;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Dousha.Storage;

/// <summary>Uploaded playlists never change, so their text is kept in memory.</summary>
public sealed class PlaylistCache
{
    private const int Limit = 500;

    private readonly ConcurrentDictionary<(string Storage, string Bucket, string Key), string> _texts = new();
    private readonly IObjectReader _reader;

    public PlaylistCache(IObjectReader reader)
    {
        _reader = reader;
    }

    public async Task<string?> GetAsync(StorageConfig storage, string key, CancellationToken cancellationToken)
    {
        var id = (storage.Id, storage.Bucket, key);
        if (_texts.TryGetValue(id, out var cached))
        {
            return cached;
        }

        var stream = await _reader.OpenAsync(storage, key, cancellationToken).ConfigureAwait(false);
        if (stream is null)
        {
            return null;
        }

        using var reader = new StreamReader(stream);
        var text = await reader.ReadToEndAsync(cancellationToken).ConfigureAwait(false);
        if (_texts.Count >= Limit)
        {
            _texts.Clear();
        }

        _texts[id] = text;
        return text;
    }
}
