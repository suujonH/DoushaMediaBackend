using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Enums;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.Entities;

namespace Jellyfin.Dousha.Library;

/// <summary>One virtual folder per pushed library, over an empty real directory of our own.</summary>
public sealed class LibraryFolders
{
    private readonly ILibraryManager _libraryManager;
    private readonly IUserManager _users;
    private readonly IDirectoryService _directories;
    private readonly IServerApplicationPaths _paths;
    private readonly LibraryState _state;
    private readonly string _root;

    public LibraryFolders(ILibraryManager libraryManager, IUserManager users, IDirectoryService directories, IServerApplicationPaths paths, LibraryState state, DoushaDatabase database)
    {
        _libraryManager = libraryManager;
        _users = users;
        _directories = directories;
        _paths = paths;
        _state = state;
        _root = Path.Combine(database.Directory, "libraries");
    }

    /// <summary>Creates or adjusts the library and returns the folder its items go into.</summary>
    internal async Task<(Folder Items, CollectionFolder Library)> EnsureAsync(WantedLibrary wanted, StoredLibrary? stored, CancellationToken cancellationToken)
    {
        var directory = Path.Combine(_root, wanted.SourceId);
        Directory.CreateDirectory(directory);
        // An empty library folder is taken for an unavailable one.
        var marker = Path.Combine(directory, "dousha.marker");
        if (!File.Exists(marker))
        {
            await File.WriteAllBytesAsync(marker, [], cancellationToken).ConfigureAwait(false);
        }

        CollectionTypeOptions? type = wanted.Type switch
        {
            ItemType.Series => CollectionTypeOptions.tvshows,
            ItemType.Movie => CollectionTypeOptions.movies,
            _ => null
        };
        var info = Find(directory);
        if (info is null)
        {
            var name = UniqueName(wanted.Name, null);
            await _libraryManager.AddVirtualFolder(name, type, Options(directory), false).ConfigureAwait(false);
            info = Find(directory) ?? throw new InvalidOperationException("The library was not created: " + name);
            stored = null;
        }
        else if (stored is not null && stored.Name != wanted.Name && UniqueName(wanted.Name, info.Name) is var newName && newName != info.Name)
        {
            info = await RenameAsync(directory, info, newName, cancellationToken).ConfigureAwait(false);
        }

        _state.Set(wanted.SourceId, new StoredLibrary(wanted.Name, info.Name));
        var library = _libraryManager.GetItemById(Guid.Parse(info.ItemId)) as CollectionFolder
            ?? throw new InvalidOperationException("No library item: " + info.Name);

        var changed = false;
        if (info.CollectionType != type)
        {
            var folder = Path.Combine(_paths.DefaultUserViewsPath, info.Name);
            foreach (var file in Directory.GetFiles(folder, "*.collection"))
            {
                File.Delete(file);
            }

            if (type is not null)
            {
                await File.WriteAllBytesAsync(Path.Combine(folder, type.ToString() + ".collection"), [], cancellationToken).ConfigureAwait(false);
            }

            library.CollectionType = type switch
            {
                CollectionTypeOptions.tvshows => CollectionType.tvshows,
                CollectionTypeOptions.movies => CollectionType.movies,
                _ => null
            };
            changed = true;
        }

        var order = wanted.Order.ToString("D4", CultureInfo.InvariantCulture);
        if (library.ForcedSortName != order)
        {
            library.ForcedSortName = order;
            changed = true;
        }

        if (changed)
        {
            await library.UpdateToRepositoryAsync(ItemUpdateType.MetadataEdit, cancellationToken).ConfigureAwait(false);
        }

        var items = _libraryManager.FindByPath(directory, true) as Folder ?? throw new InvalidOperationException("No folder for library " + info.Name);
        return (items, library);
    }

    /// <summary>Removes the library; its items must be gone already.</summary>
    internal async Task RemoveAsync(string sourceId, CancellationToken cancellationToken)
    {
        var directory = Path.Combine(_root, sourceId);
        if (Find(directory) is { } info)
        {
            var id = Guid.Parse(info.ItemId);
            var library = _libraryManager.GetItemById(id);
            _state.RemovePictures(id);
            await _libraryManager.RemoveVirtualFolder(info.Name, false).ConfigureAwait(false);
            await DropAsync(library, cancellationToken).ConfigureAwait(false);
        }

        if (_libraryManager.FindByPath(directory, true) is Folder folder)
        {
            _libraryManager.DeleteItem(folder, new DeleteOptions { DeleteFileLocation = false });
        }

        if (Directory.Exists(directory))
        {
            Directory.Delete(directory, true);
        }

        _state.RemoveLibrary(sourceId);
    }

    private async Task DropAsync(BaseItem? library, CancellationToken cancellationToken)
    {
        await _libraryManager.ValidateTopLibraryFolders(cancellationToken, true).ConfigureAwait(false);

        // Jellyfin may keep the item of a gone library folder. It owns no items (they are under our directory).
        if (library is not null)
        {
            _libraryManager.DeleteItemsUnsafeFast([library]);
        }

        _libraryManager.GetUserRootFolder().Children = null;
    }

    private VirtualFolderInfo? Find(string directory)
        => _libraryManager.GetVirtualFolders()
            .FirstOrDefault(f => f.Locations.Any(l => string.Equals(Path.GetFullPath(l), Path.GetFullPath(directory), StringComparison.OrdinalIgnoreCase)));

    /// <summary>A directory name for the library: valid, and not taken by another library.</summary>
    private string UniqueName(string name, string? current)
    {
        var invalid = Path.GetInvalidFileNameChars().Concat("<>:\"/\\|?*").ToHashSet();
        var clean = new string(name.Select(c => invalid.Contains(c) || char.IsControl(c) ? ' ' : c).ToArray()).Trim(' ', '.');
        clean = clean.Length == 0 ? "Library" : clean[..Math.Min(clean.Length, 100)].TrimEnd(' ', '.');
        Directory.CreateDirectory(_paths.DefaultUserViewsPath);
        var taken = Directory.GetDirectories(_paths.DefaultUserViewsPath)
            .Select(d => Path.GetFileName(d))
            .Where(d => !string.Equals(d, current, StringComparison.OrdinalIgnoreCase))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var result = clean;
        for (var i = 2; taken.Contains(result); i++)
        {
            result = string.Create(CultureInfo.InvariantCulture, $"{clean} {i}");
        }

        return result;
    }

    /// <summary>As the dashboard renames: the directory moves, and user settings follow the new library id.</summary>
    private async Task<VirtualFolderInfo> RenameAsync(string directory, VirtualFolderInfo info, string name, CancellationToken cancellationToken)
    {
        var source = Path.Combine(_paths.DefaultUserViewsPath, info.Name);
        var target = Path.Combine(_paths.DefaultUserViewsPath, name);
        if (string.Equals(source, target, StringComparison.OrdinalIgnoreCase))
        {
            var temporary = Path.Combine(_paths.DefaultUserViewsPath, Guid.NewGuid().ToString("N"));
            _directories.Move(source, temporary);
            source = temporary;
        }

        var oldLibrary = _libraryManager.GetItemById(Guid.Parse(info.ItemId));
        _directories.Move(source, target);
        CollectionFolder.OnCollectionFolderChange();
        await DropAsync(oldLibrary, cancellationToken).ConfigureAwait(false);
        var renamed = Find(directory) ?? throw new InvalidOperationException("The library was lost in a rename: " + name);
        _state.RemovePictures(Guid.Parse(info.ItemId));
        await ReplaceInUsersAsync(Guid.Parse(info.ItemId), Guid.Parse(renamed.ItemId)).ConfigureAwait(false);
        return renamed;
    }

    private async Task ReplaceInUsersAsync(Guid oldId, Guid newId)
    {
        PreferenceKind[] kinds =
        [
            PreferenceKind.EnabledFolders, PreferenceKind.BlockedMediaFolders, PreferenceKind.OrderedViews,
            PreferenceKind.MyMediaExcludes, PreferenceKind.LatestItemExcludes, PreferenceKind.GroupedFolders
        ];
        foreach (var user in _users.GetUsers().ToList())
        {
            var changed = false;
            foreach (var kind in kinds)
            {
                var values = user.GetPreferenceValues<Guid>(kind);
                if (values.Contains(oldId))
                {
                    user.SetPreference(kind, values.Select(v => v.Equals(oldId) ? newId : v).ToArray());
                    changed = true;
                }
            }

            if (changed)
            {
                await _users.UpdateUserAsync(user).ConfigureAwait(false);
            }
        }
    }

    // Everything automatic is off: the manager pushes all there is.
    private static LibraryOptions Options(string directory) => new()
    {
        PathInfos = [new MediaPathInfo(directory)],
        EnableRealtimeMonitor = false,
        EnableLUFSScan = false,
        EnableChapterImageExtraction = false,
        ExtractChapterImagesDuringLibraryScan = false,
        EnableTrickplayImageExtraction = false,
        ExtractTrickplayImagesDuringLibraryScan = false,
        SaveLocalMetadata = false,
        EnableAutomaticSeriesGrouping = false,
        EnableEmbeddedTitles = false,
        EnableEmbeddedEpisodeInfos = false,
        AutomaticRefreshIntervalDays = 0,
        AutomaticallyAddToCollection = false,
        EnablePhotos = false,
        SaveSubtitlesWithMedia = false,
        SaveLyricsWithMedia = false,
        SaveTrickplayWithMedia = false,
        MetadataSavers = [],
        SubtitleDownloadLanguages = [],
        TypeOptions = new[] { "Movie", "Series", "Season", "Episode" }
            .Select(t => new TypeOptions { Type = t, MetadataFetchers = [], MetadataFetcherOrder = [], ImageFetchers = [], ImageFetcherOrder = [] })
            .ToArray()
    };
}
