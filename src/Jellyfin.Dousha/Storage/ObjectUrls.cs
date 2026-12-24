using System;
using System.Linq;

namespace Jellyfin.Dousha.Storage;

/// <summary>Object addresses in a bucket and on the Worker.</summary>
public static class ObjectUrls
{
    private const int DefaultTtl = 21600;

    public static string EncodeKey(string key) => string.Join('/', key.Split('/').Select(s => SigV4.UriEncode(s, false)));

    public static Uri Bucket(StorageConfig storage, string key)
    {
        var host = storage.Endpoint.Trim();
        var scheme = host.IndexOf("://", StringComparison.Ordinal);
        if (scheme >= 0)
        {
            host = host[(scheme + 3)..];
        }

        host = host.TrimEnd('/');
        if (host.Length == 0)
        {
            host = $"s3.{Region(storage)}.amazonaws.com";
        }

        var protocol = storage.UseHttp ? "http" : "https";
        return new Uri(storage.ForcePathStyle
            ? $"{protocol}://{host}/{SigV4.UriEncode(storage.Bucket, false)}/{EncodeKey(key)}"
            : $"{protocol}://{storage.Bucket}.{host}/{EncodeKey(key)}");
    }

    public static string Region(StorageConfig storage) => string.IsNullOrWhiteSpace(storage.Region) ? "us-east-1" : storage.Region;

    public static AwsCredentials Credentials(StorageConfig storage)
        => string.IsNullOrEmpty(storage.AccessKeyId) || string.IsNullOrEmpty(storage.SecretAccessKey)
            ? throw new InvalidOperationException($"Storage {storage.Id} has no credentials")
            : new AwsCredentials(storage.AccessKeyId, storage.SecretAccessKey, storage.SessionToken);

    public static string Presign(StorageConfig storage, string key, string method, DateTimeOffset now)
        => SigV4.Presign(method, Bucket(storage, key), Region(storage), "s3", Credentials(storage), storage.HmacTtlSeconds ?? DefaultTtl, now);

    /// <summary>The playback address below a ticket; relative URIs in playlists stay below it.</summary>
    public static string WorkerMedia(WorkerConfig worker, string ticket, string storageId, string key)
        => $"{worker.Url.TrimEnd('/')}/m/{ticket}/{SigV4.UriEncode(storageId, true)}/{EncodeKey(key)}";

    public static Uri WorkerObject(WorkerConfig worker, string storageId, string key)
        => new($"{worker.Url.TrimEnd('/')}/admin/v1/object/{SigV4.UriEncode(storageId, true)}/{EncodeKey(key)}");
}
