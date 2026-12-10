using Amazon;
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using DoushaMediaBackend.Catalog;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Options;

namespace DoushaMediaBackend.Storage;

/// <summary>Access to the media bucket (transcoded HLS products).</summary>
public interface IMediaStorage
{
    /// <summary>A URL a client can GET directly: MediaBaseUrl + key, or a presigned S3 URL.</summary>
    string GetUrl(string key);

    /// <summary>True when URLs are public (MediaBaseUrl), so playlists can be referenced directly.</summary>
    bool HasPublicBaseUrl { get; }

    /// <summary>Reads a small text object (media playlists).</summary>
    Task<string?> GetTextAsync(string key, CancellationToken ct);
}

public sealed class S3MediaStorage : IMediaStorage, IDisposable
{
    private readonly DoushaOptions _options;
    private readonly CatalogStore _catalog;
    private readonly IMemoryCache _cache;
    private readonly IHttpClientFactory _http;
    private readonly ILogger<S3MediaStorage> _logger;
    private readonly AmazonS3Client? _client;

    public S3MediaStorage(IOptions<DoushaOptions> options, CatalogStore catalog, IMemoryCache cache, IHttpClientFactory http, ILogger<S3MediaStorage> logger)
    {
        _options = options.Value;
        _catalog = catalog;
        _cache = cache;
        _http = http;
        _logger = logger;
        var s3 = _options.S3;
        if (!string.IsNullOrEmpty(s3.Bucket) && !string.IsNullOrEmpty(s3.AccessKeyId))
        {
            var config = new AmazonS3Config { ForcePathStyle = s3.ForcePathStyle };
            if (!string.IsNullOrEmpty(s3.Endpoint))
            {
                config.ServiceURL = s3.Endpoint;
                config.AuthenticationRegion = s3.Region;
            }
            else
            {
                config.RegionEndpoint = RegionEndpoint.GetBySystemName(s3.Region);
            }

            _client = new AmazonS3Client(new BasicAWSCredentials(s3.AccessKeyId, s3.SecretAccessKey), config);
        }
        else
        {
            _logger.LogWarning("S3 is not configured (Dousha:S3:Bucket / AccessKeyId); media URLs need MediaBaseUrl");
        }
    }

    private string? BaseUrl
    {
        get
        {
            var url = !string.IsNullOrWhiteSpace(_options.MediaBaseUrl) ? _options.MediaBaseUrl : _catalog.Current.MediaBaseUrl;
            return string.IsNullOrWhiteSpace(url) ? null : url.TrimEnd('/') + "/";
        }
    }

    public bool HasPublicBaseUrl => BaseUrl is not null;

    public string GetUrl(string key)
    {
        key = key.TrimStart('/');
        if (BaseUrl is { } baseUrl)
        {
            return baseUrl + string.Join('/', key.Split('/').Select(Uri.EscapeDataString));
        }

        if (_client is null)
        {
            throw new InvalidOperationException("Neither MediaBaseUrl nor S3 credentials are configured");
        }

        // Presigning is local; cache per key for a fraction of the lifetime so URLs stay cacheable by players.
        var lifetime = TimeSpan.FromMinutes(Math.Max(5, _options.S3.PresignMinutes));
        return _cache.GetOrCreate("presign:" + key, entry =>
        {
            entry.AbsoluteExpirationRelativeToNow = lifetime / 4;
            return _client.GetPreSignedURL(new GetPreSignedUrlRequest
            {
                BucketName = _options.S3.Bucket,
                Key = key,
                Verb = HttpVerb.GET,
                Expires = DateTime.UtcNow.Add(lifetime),
                Protocol = _options.S3.Endpoint.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ? Protocol.HTTP : Protocol.HTTPS,
            });
        })!;
    }

    public async Task<string?> GetTextAsync(string key, CancellationToken ct)
    {
        key = key.TrimStart('/');
        if (_cache.TryGetValue("text:" + key, out string? cached))
        {
            return cached;
        }

        string? text;
        try
        {
            if (_client is not null)
            {
                using var response = await _client.GetObjectAsync(_options.S3.Bucket, key, ct);
                using var reader = new StreamReader(response.ResponseStream);
                text = await reader.ReadToEndAsync(ct);
            }
            else if (BaseUrl is not null)
            {
                using var response = await _http.CreateClient("media").GetAsync(GetUrl(key), ct);
                text = response.IsSuccessStatusCode ? await response.Content.ReadAsStringAsync(ct) : null;
            }
            else
            {
                return null;
            }
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            return null;
        }

        // Products under media/<sha256>/ never change.
        if (text is not null)
        {
            _cache.Set("text:" + key, text, new MemoryCacheEntryOptions { SlidingExpiration = TimeSpan.FromHours(6), Size = text.Length });
        }

        return text;
    }

    public void Dispose() => _client?.Dispose();
}
