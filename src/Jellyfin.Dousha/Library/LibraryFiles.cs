using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Dousha.Library;

/// <summary>The server's copies of pictures and subtitles. A failed one is tried again by the next apply.</summary>
public sealed class LibraryFiles
{
    private const int DefaultSide = 1280;

    private readonly IObjectReader _reader;
    private readonly IProviderManager _providers;
    private readonly ILibraryManager _libraryManager;
    private readonly LibraryState _state;
    private readonly ILogger<LibraryFiles> _logger;

    public LibraryFiles(IObjectReader reader, IProviderManager providers, ILibraryManager libraryManager, LibraryState state, DoushaDatabase database, ILogger<LibraryFiles> logger)
    {
        _reader = reader;
        _providers = providers;
        _libraryManager = libraryManager;
        _state = state;
        _logger = logger;
        SubtitleDirectory = Path.Combine(database.Directory, "subtitles");
    }

    internal string SubtitleDirectory { get; }

    /// <summary>Brings an item's pictures up to date; unchanged ones are not fetched again.</summary>
    internal async Task<bool> PicturesAsync(BaseItem owner, Folder parent, IReadOnlyList<Picture> pictures, StorageConfig? storage, CancellationToken cancellationToken)
    {
        var applied = _state.Pictures(owner.Id);
        var complete = true;
        var groups = pictures.GroupBy(p => p.Type).ToDictionary(g => g.Key, g => g.OrderBy(p => p.Ordinal).ToList(), StringComparer.Ordinal);
        foreach (var name in applied.Keys.Where(k => !groups.ContainsKey(k)).ToList())
        {
            if (Enum.TryParse<ImageType>(name, out var type))
            {
                await ClearAsync(owner, type).ConfigureAwait(false);
            }

            _state.SetPictures(owner.Id, name, null);
        }

        foreach (var (name, group) in groups)
        {
            var signature = string.Join(' ', group.Select(p => $"{p.Sha}/{p.Side}"));
            if (!Enum.TryParse<ImageType>(name, out var type) || storage is null
                || (applied.GetValueOrDefault(name) == signature && owner.HasImage(type)))
            {
                continue;
            }

            try
            {
                var images = new List<byte[]>();
                foreach (var picture in group)
                {
                    images.Add(await FetchPictureAsync(storage, picture, cancellationToken).ConfigureAwait(false));
                }

                await ClearAsync(owner, type).ConfigureAwait(false);
                for (var i = 0; i < images.Count; i++)
                {
                    using var stream = new MemoryStream(images[i], false);
                    await _providers.SaveImage(owner, stream, MimeType(images[i]), type, type == ImageType.Backdrop ? i : null, cancellationToken).ConfigureAwait(false);
                }

                await _libraryManager.UpdateItemAsync(owner, parent, ItemUpdateType.ImageUpdate, cancellationToken).ConfigureAwait(false);
                _state.SetPictures(owner.Id, name, signature);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "Picture {Type} of {Name} failed", name, owner.Name);
                complete = false;
            }
        }

        return complete;
    }

    /// <summary>Downloads missing subtitles and removes unused files.</summary>
    internal async Task<bool> SubtitlesAsync(IEnumerable<MediaEntry> media, DoushaConfig config, CancellationToken cancellationToken)
    {
        Directory.CreateDirectory(SubtitleDirectory);
        var wanted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var complete = true;
        foreach (var entry in media)
        {
            foreach (var subtitle in entry.Subtitles)
            {
                var path = MediaStreams.SubtitlePath(SubtitleDirectory, subtitle);
                if (!wanted.Add(path) || File.Exists(path) || config.Find(entry.StorageId) is not { } storage)
                {
                    continue;
                }

                try
                {
                    var source = await _reader.OpenAsync(storage, subtitle.Key, cancellationToken).ConfigureAwait(false)
                        ?? throw new FileNotFoundException("Missing object", subtitle.Key);
                    await using (source.ConfigureAwait(false))
                    {
                        var target = File.Create(path + ".tmp");
                        await using (target.ConfigureAwait(false))
                        {
                            await source.CopyToAsync(target, cancellationToken).ConfigureAwait(false);
                        }
                    }

                    File.Move(path + ".tmp", path, true);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    _logger.LogWarning(ex, "Subtitle {Key} failed", subtitle.Key);
                    complete = false;
                }
            }
        }

        foreach (var file in Directory.GetFiles(SubtitleDirectory).Where(f => !wanted.Contains(f)))
        {
            File.Delete(file);
        }

        return complete;
    }

    private static async Task ClearAsync(BaseItem item, ImageType type)
    {
        for (var i = item.GetImages(type).Count() - 1; i >= 0; i--)
        {
            await item.DeleteImageAsync(type, i).ConfigureAwait(false);
        }
    }

    private async Task<byte[]> FetchPictureAsync(StorageConfig storage, Picture picture, CancellationToken cancellationToken)
    {
        var source = await _reader.OpenAsync(storage, $"images/{picture.Sha}/{picture.Side}", cancellationToken).ConfigureAwait(false);
        if (source is null && picture.Side != DefaultSide)
        {
            source = await _reader.OpenAsync(storage, $"images/{picture.Sha}/{DefaultSide}", cancellationToken).ConfigureAwait(false);
        }

        await using (source ?? throw new FileNotFoundException("Missing picture " + picture.Sha))
        {
            using var buffer = new MemoryStream();
            await source.CopyToAsync(buffer, cancellationToken).ConfigureAwait(false);
            return buffer.ToArray();
        }
    }

    private static string MimeType(byte[] image) => image switch
    {
        [0x89, 0x50, 0x4E, 0x47, ..] => "image/png",
        [0x47, 0x49, 0x46, ..] => "image/gif",
        [0x52, 0x49, 0x46, 0x46, ..] => "image/webp",
        _ => "image/jpeg"
    };
}
