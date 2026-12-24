using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;

namespace Jellyfin.Dousha.Library;

/// <summary>The media of the applied items, loaded at startup from what was applied last.</summary>
public sealed class MediaIndex : IMediaIndex
{
    private readonly ConcurrentDictionary<Guid, MediaEntry> _entries = new();

    public MediaIndex(LibraryState state)
    {
        foreach (var (id, item) in state.Items())
        {
            Set(id, item.Media);
        }
    }

    public MediaEntry? Find(Guid itemId) => _entries.GetValueOrDefault(itemId);

    public IReadOnlyList<Guid> ItemsAt(string storageId, string prefix)
        => _entries.Values
            .Where(e => string.Equals(e.StorageId, storageId, StringComparison.OrdinalIgnoreCase) && string.Equals(e.Prefix, prefix, StringComparison.Ordinal))
            .Select(e => e.ItemId)
            .ToList();

    internal void Set(Guid itemId, MediaEntry? entry)
    {
        if (entry is null)
        {
            _entries.TryRemove(itemId, out _);
        }
        else
        {
            _entries[itemId] = entry;
        }
    }
}
