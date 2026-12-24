using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using Jellyfin.Dousha.Sync;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Persistence;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Dousha.Library;

/// <summary>Applies the difference between the pushed rows and what Jellyfin has.</summary>
public sealed class LibraryApplier
{
    private readonly SyncStore _sync;
    private readonly IDoushaConfigStore _config;
    private readonly ILibraryManager _libraryManager;
    private readonly IMediaStreamRepository _streams;
    private readonly IChapterManager _chapters;
    private readonly IAccessRevoker _revoker;
    private readonly LibraryFolders _folders;
    private readonly LibraryFiles _files;
    private readonly LibraryState _state;
    private readonly MediaIndex _index;
    private readonly ILogger<LibraryApplier> _logger;

    public LibraryApplier(
        SyncStore sync,
        IDoushaConfigStore config,
        ILibraryManager libraryManager,
        IMediaStreamRepository streams,
        IChapterManager chapters,
        IAccessRevoker revoker,
        LibraryFolders folders,
        LibraryFiles files,
        LibraryState state,
        MediaIndex index,
        ILogger<LibraryApplier> logger)
    {
        _sync = sync;
        _config = config;
        _libraryManager = libraryManager;
        _streams = streams;
        _chapters = chapters;
        _revoker = revoker;
        _folders = folders;
        _files = files;
        _state = state;
        _index = index;
        _logger = logger;
    }

    /// <summary>One full pass. False when something is left to retry.</summary>
    public async Task<bool> ApplyAsync(CancellationToken cancellationToken)
    {
        var config = _config.Current;
        var wanted = CatalogReader.Read(_sync.ReadAll(), config);
        var complete = true;
        var libraries = _state.Libraries();
        var folders = new Dictionary<string, (Folder Items, CollectionFolder Library)>(StringComparer.Ordinal);
        foreach (var library in wanted)
        {
            await Try(library.Name, async () => folders[library.SourceId] = await _folders.EnsureAsync(library, libraries.GetValueOrDefault(library.SourceId), cancellationToken).ConfigureAwait(false)).ConfigureAwait(false);
        }

        var items = new List<(Guid Id, WantedLibrary Library, WantedItem Item)>();
        foreach (var library in wanted)
        {
            items.AddRange(library.Items.Select(i => (IdOf(i.Path, i.Type), library, i)));
        }

        var byId = items.DistinctBy(i => i.Id).ToDictionary(i => i.Id);
        var applied = _state.Items();
        foreach (var (id, old) in applied)
        {
            if (old.Media is { } media
                && (!byId.TryGetValue(id, out var next) || next.Library.SourceId != old.Library || next.Item.EffectiveRating != old.Rating))
            {
                _revoker.RevokePrefix(media.StorageId, media.Prefix);
            }
        }

        // A changed kind (folder to series...) keeps the id but needs a new item.
        foreach (var (id, _) in applied.Where(a => byId.TryGetValue(a.Key, out var next) && next.Item.Type != a.Value.Type).OrderByDescending(a => a.Value.Depth).ToList())
        {
            Delete(id);
            applied.Remove(id);
        }

        var saved = new Dictionary<string, BaseItem>(StringComparer.Ordinal);
        foreach (var (id, library, item) in items)
        {
            if (!folders.TryGetValue(library.SourceId, out var folder))
            {
                complete = false;
                continue;
            }

            var parent = item.ParentPath is null ? folder.Items : saved.GetValueOrDefault(item.ParentPath) as Folder;
            if (parent is null)
            {
                complete = false;
                continue;
            }

            await Try(item.Name, async () => saved[item.Path] = await SaveAsync(id, library, item, parent, applied.GetValueOrDefault(id), saved, cancellationToken).ConfigureAwait(false)).ConfigureAwait(false);
        }

        foreach (var (id, _) in applied.Where(a => !byId.ContainsKey(a.Key)).OrderByDescending(a => a.Value.Depth).ToList())
        {
            Delete(id);
        }

        foreach (var sourceId in _state.Libraries().Keys.Where(k => wanted.All(w => w.SourceId != k)).ToList())
        {
            await Try(sourceId, () => _folders.RemoveAsync(sourceId, cancellationToken)).ConfigureAwait(false);
        }

        foreach (var library in wanted)
        {
            if (!folders.TryGetValue(library.SourceId, out var folder))
            {
                continue;
            }

            var storage = config.Find(config.LibraryImageStorages.GetValueOrDefault(library.SourceId)) ?? config.Find(null);
            complete &= await _files.PicturesAsync(folder.Library, _libraryManager.GetUserRootFolder(), library.Pictures, storage, cancellationToken).ConfigureAwait(false);
            foreach (var item in library.Items)
            {
                if (saved.TryGetValue(item.Path, out var entity))
                {
                    var parent = item.ParentPath is null ? folder.Items : (Folder)saved[item.ParentPath];
                    complete &= await _files.PicturesAsync(entity, parent, item.Pictures, storage, cancellationToken).ConfigureAwait(false);
                }
            }
        }

        complete &= await _files.SubtitlesAsync(items.Select(i => i.Item.Media).OfType<MediaEntry>(), config, cancellationToken).ConfigureAwait(false);
        return complete;

        async Task Try(string name, Func<Task> action)
        {
            try
            {
                await action().ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogError(ex, "Applying {Name} failed", name);
                complete = false;
            }
        }
    }

    // The id ignores Movie/Episode and Series/Season/Folder, so a regrouped item keeps its play state.
    private Guid IdOf(string path, ItemType type)
        => _libraryManager.GetNewItemId(path, type is ItemType.Movie or ItemType.Episode ? typeof(Video) : typeof(Folder));

    private static Type ClrType(ItemType type) => type switch
    {
        ItemType.Movie => typeof(Movie),
        ItemType.Series => typeof(Series),
        ItemType.Season => typeof(Season),
        ItemType.Episode => typeof(Episode),
        _ => typeof(Folder)
    };

    private void Delete(Guid id)
    {
        _index.Set(id, null);
        if (_libraryManager.GetItemById(id) is { } item)
        {
            // The cached children may still list what has just moved away.
            if (item is Folder folder)
            {
                folder.Children = null;
            }

            _libraryManager.DeleteItem(item, new DeleteOptions { DeleteFileLocation = false });
        }

        _state.RemoveItem(id);
    }

    private async Task<BaseItem> SaveAsync(
        Guid id,
        WantedLibrary library,
        WantedItem wanted,
        Folder parent,
        StoredItem? old,
        Dictionary<string, BaseItem> saved,
        CancellationToken cancellationToken)
    {
        var hash = Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(wanted)));
        var existing = _libraryManager.GetItemById(id);
        if (existing is not null && existing.GetType() == ClrType(wanted.Type) && old?.Hash == hash)
        {
            return existing;
        }

        var item = existing is not null && existing.GetType() == ClrType(wanted.Type) ? existing : (BaseItem)Activator.CreateInstance(ClrType(wanted.Type))!;
        var isNew = !ReferenceEquals(item, existing);
        var oldParent = isNew ? null : item.GetParent() as Folder;
        item.Id = id;
        Fill(item, wanted, parent);
        if (item is Season season)
        {
            var series = saved[wanted.SeriesPath!];
            season.SeriesId = series.Id;
            season.SeriesName = wanted.SeriesName;
            season.SeriesPresentationUniqueKey = series.PresentationUniqueKey;
        }
        else if (item is Episode episode)
        {
            var series = saved[wanted.SeriesPath!];
            episode.SeriesId = series.Id;
            episode.SeriesName = wanted.SeriesName;
            episode.SeriesPresentationUniqueKey = series.PresentationUniqueKey;
            episode.SeasonId = saved[wanted.SeasonPath!].Id;
            episode.SeasonName = wanted.SeasonName;
        }

        item.PresentationUniqueKey = item.CreatePresentationUniqueKey();

        var media = wanted.Media is null ? null : wanted.Media with { ItemId = id };
        var streams = media is null ? null : MediaStreams.Build(media, _files.SubtitleDirectory);
        if (item is Video video)
        {
            video.RunTimeTicks = TimeSpan.FromMilliseconds(media!.DurationMs).Ticks;
            video.Container = "mp4";
            video.Width = media.Video.Count > 0 ? media.Video[0].Width : 0;
            video.Height = media.Video.Count > 0 ? media.Video[0].Height : 0;
            video.TotalBitrate = (int)((media.Video.Count > 0 ? media.Video[0].BitRate : 0) + (media.Audio.Count > 0 ? media.Audio[0].BitRate : 0));
            video.HasSubtitles = media.Subtitles.Count > 0;
            video.DefaultVideoStreamIndex = media.Video.Count > 0 ? 0 : null;
        }

        if (isNew)
        {
            _state.RemovePictures(id);
            _libraryManager.CreateItem(item, parent);
            await _libraryManager.ReattachUserDataAsync(item, cancellationToken).ConfigureAwait(false);
        }
        else
        {
            await _libraryManager.UpdateItemAsync(item, parent, ItemUpdateType.MetadataImport, cancellationToken).ConfigureAwait(false);
            if (oldParent is not null && !oldParent.Id.Equals(parent.Id))
            {
                oldParent.Children = null;
            }
        }

        if (streams is not null)
        {
            _streams.SaveMediaStreams(id, streams, cancellationToken);
            _chapters.SaveChapters(item, wanted.Chapters.Select(c => new ChapterInfo { StartPositionTicks = TimeSpan.FromMilliseconds(c.StartMs).Ticks, Name = c.Name }).ToList());
        }

        await SavePeopleAsync(item, wanted.People, cancellationToken).ConfigureAwait(false);

        _index.Set(id, media);
        var depth = wanted.Chain.Count(c => c == ':');
        _state.Set(id, new StoredItem(library.SourceId, depth, wanted.Type, hash, wanted.EffectiveRating, media));
        return item;
    }

    private static void Fill(BaseItem item, WantedItem wanted, Folder parent)
    {
        item.SetParent(parent);
        item.Path = wanted.Path;
        item.Name = wanted.Name;
        item.ForcedSortName = wanted.SortName;
        item.Overview = wanted.Overview;
        var premiere = wanted.PremiereDate is { } ms ? DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime : (DateTime?)null;
        item.PremiereDate = premiere;
        item.ProductionYear = wanted.Year ?? premiere?.Year;
        item.OfficialRating = wanted.OfficialRating;
        item.CommunityRating = (float?)wanted.CommunityRating;
        item.Genres = wanted.Genres;
        item.Studios = wanted.Studios;
        item.ProviderIds = new Dictionary<string, string>(wanted.ProviderIds, StringComparer.OrdinalIgnoreCase);
        item.DateCreated = DateTimeOffset.FromUnixTimeMilliseconds(wanted.DateCreated).UtcDateTime;
        item.DateModified = DateTimeOffset.FromUnixTimeMilliseconds(wanted.DateModified).UtcDateTime;
        item.DateLastRefreshed = DateTime.UtcNow;
        item.IndexNumber = wanted.IndexNumber;
        item.ParentIndexNumber = wanted.ParentIndexNumber;
        item.IsLocked = true;
        item.IsVirtualItem = false;
    }

    private async Task SavePeopleAsync(BaseItem item, IReadOnlyList<Person> people, CancellationToken cancellationToken)
    {
        if (!item.SupportsPeople)
        {
            return;
        }

        var list = people.Select((p, i) => new PersonInfo
        {
            ItemId = item.Id,
            Name = p.Name.Trim(),
            Role = p.Role ?? string.Empty,
            Type = Enum.TryParse<PersonKind>(p.Type, true, out var kind) ? kind : PersonKind.Actor,
            SortOrder = i
        }).ToList();
        await _libraryManager.UpdatePeopleAsync(item, list, cancellationToken).ConfigureAwait(false);

        // A person never refreshed would be scraped by the weekly people task.
        foreach (var info in list)
        {
            if (_libraryManager.GetPerson(info.Name) is { } person && person.DateLastRefreshed == default)
            {
                person.DateLastRefreshed = DateTime.UtcNow;
                await person.UpdateToRepositoryAsync(ItemUpdateType.MetadataEdit, cancellationToken).ConfigureAwait(false);
            }
        }
    }
}
