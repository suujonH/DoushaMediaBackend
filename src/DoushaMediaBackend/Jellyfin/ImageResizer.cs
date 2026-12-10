using System.Globalization;
using Microsoft.Extensions.Caching.Memory;
using SkiaSharp;

namespace DoushaMediaBackend.Jellyfin;

/// <summary>Resize/re-encode parameters taken from Jellyfin image query strings.</summary>
public sealed record ImageRequest(int? MaxWidth, int? MaxHeight, int? Width, int? Height, int? FillWidth, int? FillHeight, int Quality, string? Format)
{
    /// <summary>Parses the query; null when it asks for neither a size nor a format (serve the original).</summary>
    public static ImageRequest? Parse(IQueryCollection q)
    {
        int? Int(string name) => int.TryParse(q[name].ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var v) && v > 0 ? v : null;

        var format = q["format"].ToString().ToLowerInvariant() switch
        {
            "jpg" or "jpeg" => "jpeg",
            "png" => "png",
            "webp" => "webp",
            _ => null,
        };
        var quality = Int("quality") is { } qv ? Math.Clamp(qv, 1, 100) : 90;
        var r = new ImageRequest(Int("maxWidth"), Int("maxHeight"), Int("width"), Int("height"), Int("fillWidth"), Int("fillHeight"), quality, format);
        return r is { MaxWidth: null, MaxHeight: null, Width: null, Height: null, FillWidth: null, FillHeight: null, Format: null } ? null : r;
    }

    public string Key => string.Join('-', MaxWidth, MaxHeight, Width, Height, FillWidth, FillHeight, Quality, Format);

    /// <summary>Target size following Jellyfin's DimensionHelper, but always keeping aspect ratio and never upscaling.</summary>
    public (int Width, int Height) TargetSize(int srcW, int srcH)
    {
        double scale = 1;
        if (FillWidth is not null || FillHeight is not null)
        {
            // Cover the fill box: the smaller of the two ratios that make each side reach its target.
            var sx = FillWidth is { } fw ? (double)fw / srcW : 0;
            var sy = FillHeight is { } fh ? (double)fh / srcH : 0;
            scale = Math.Max(sx, sy);
        }
        else if (Width is { } w && Height is { } h)
        {
            scale = Math.Min((double)w / srcW, (double)h / srcH);
        }
        else if (Width is { } w2)
        {
            scale = (double)w2 / srcW;
        }
        else if (Height is { } h2)
        {
            scale = (double)h2 / srcH;
        }

        if (MaxWidth is { } mw)
        {
            scale = Math.Min(scale, (double)mw / srcW);
        }

        if (MaxHeight is { } mh)
        {
            scale = Math.Min(scale, (double)mh / srcH);
        }

        scale = Math.Min(scale, 1);
        return (Math.Max(1, (int)Math.Round(srcW * scale)), Math.Max(1, (int)Math.Round(srcH * scale)));
    }
}

/// <summary>Resizes catalog images with SkiaSharp and keeps the results in a size-capped memory cache.</summary>
public sealed class ImageResizer : IDisposable
{
    private const long CacheBytes = 128L * 1024 * 1024;

    private readonly MemoryCache _cache = new(new MemoryCacheOptions { SizeLimit = CacheBytes });

    /// <summary>Returns the transformed image, or null when the original bytes should be served as they are.</summary>
    public (byte[] Data, string Mime)? Get(string imageId, byte[] source, string sourceMime, ImageRequest request)
    {
        // Image ids are content hashes, so a cached variant never goes stale.
        var key = imageId + "|" + request.Key;
        if (_cache.TryGetValue(key, out (byte[] Data, string Mime)? hit))
        {
            return hit;
        }

        var result = Transform(source, sourceMime, request);
        _cache.Set(key, result, new MemoryCacheEntryOptions { Size = 64 + (result?.Data.Length ?? 0) });
        return result;
    }

    private static (byte[] Data, string Mime)? Transform(byte[] source, string sourceMime, ImageRequest request)
    {
        using var codec = SKCodec.Create(new SKMemoryStream(source));
        using var bitmap = codec is null ? null : SKBitmap.Decode(codec);
        if (bitmap is null)
        {
            return null; // Undecodable: fall back to the stored bytes.
        }

        var (w, h) = request.TargetSize(bitmap.Width, bitmap.Height);
        var sourceFormat = sourceMime switch
        {
            "image/png" => "png",
            "image/webp" => "webp",
            _ => "jpeg",
        };
        var format = request.Format ?? sourceFormat;
        if (w == bitmap.Width && h == bitmap.Height && format == sourceFormat)
        {
            return null;
        }

        using var resized = w == bitmap.Width && h == bitmap.Height
            ? bitmap.Copy()
            : bitmap.Resize(new SKImageInfo(w, h, bitmap.ColorType, bitmap.AlphaType), new SKSamplingOptions(SKCubicResampler.Mitchell));
        if (resized is null)
        {
            return null;
        }

        using var image = SKImage.FromBitmap(resized);
        var (skFormat, mime) = format switch
        {
            "png" => (SKEncodedImageFormat.Png, "image/png"),
            "webp" => (SKEncodedImageFormat.Webp, "image/webp"),
            _ => (SKEncodedImageFormat.Jpeg, "image/jpeg"),
        };
        using var data = image.Encode(skFormat, request.Quality);
        return data is null ? null : (data.ToArray(), mime);
    }

    public void Dispose() => _cache.Dispose();
}
