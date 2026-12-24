using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace Jellyfin.Dousha.Storage;

public sealed record AwsCredentials(string AccessKeyId, string SecretAccessKey, string? SessionToken)
{
    // Keep secrets out of logs and exception texts.
    public override string ToString() => "AwsCredentials";
}

/// <summary>AWS Signature V4 for S3: query-string presign and header signing.</summary>
public static class SigV4
{
    public const string EmptySha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    public const string UnsignedPayload = "UNSIGNED-PAYLOAD";

    private const string Algorithm = "AWS4-HMAC-SHA256";

    public static string UriEncode(string value, bool encodeSlash)
    {
        var sb = new StringBuilder(value.Length);
        foreach (var b in Encoding.UTF8.GetBytes(value))
        {
            var c = (char)b;
            if (char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.' or '~' || (c == '/' && !encodeSlash))
            {
                sb.Append(c);
            }
            else
            {
                sb.Append('%').Append(b.ToString("X2", CultureInfo.InvariantCulture));
            }
        }

        return sb.ToString();
    }

    public static string AmzDate(DateTimeOffset now) => now.UtcDateTime.ToString("yyyyMMdd'T'HHmmss'Z'", CultureInfo.InvariantCulture);

    public static byte[] SigningKey(string secret, string date8, string region, string service)
    {
        var key = Hmac(Encoding.UTF8.GetBytes("AWS4" + secret), date8);
        key = Hmac(key, region);
        key = Hmac(key, service);
        return Hmac(key, "aws4_request");
    }

    public static string CanonicalRequest(string method, Uri url, IReadOnlyDictionary<string, string> headers, IReadOnlyList<string> signedHeaders, string payloadHash)
    {
        var block = new StringBuilder();
        foreach (var name in signedHeaders)
        {
            var value = headers.TryGetValue(name, out var v) ? string.Join(' ', v.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)) : string.Empty;
            block.Append(name).Append(':').Append(value).Append('\n');
        }

        return string.Join('\n', method, url.AbsolutePath, CanonicalQuery(QueryOf(url)), block.ToString(), string.Join(';', signedHeaders), payloadHash);
    }

    public static string Presign(string method, Uri url, string region, string service, AwsCredentials credentials, int expiresSeconds, DateTimeOffset now)
    {
        var expires = Math.Clamp(expiresSeconds, 1, 604800);
        var stamp = AmzDate(now);
        var query = QueryOf(url);
        query.Add(("X-Amz-Algorithm", Algorithm));
        query.Add(("X-Amz-Credential", $"{credentials.AccessKeyId}/{stamp[..8]}/{region}/{service}/aws4_request"));
        query.Add(("X-Amz-Date", stamp));
        query.Add(("X-Amz-Expires", expires.ToString(CultureInfo.InvariantCulture)));
        query.Add(("X-Amz-SignedHeaders", "host"));
        if (!string.IsNullOrEmpty(credentials.SessionToken))
        {
            query.Add(("X-Amz-Security-Token", credentials.SessionToken));
        }

        var canonicalQuery = CanonicalQuery(query);
        var canonical = string.Join('\n', method, url.AbsolutePath, canonicalQuery, "host:" + url.Authority + "\n", "host", UnsignedPayload);
        var (signature, _) = Sign(canonical, credentials, region, service, stamp);
        return $"{url.Scheme}://{url.Authority}{url.AbsolutePath}?{canonicalQuery}&X-Amz-Signature={signature}";
    }

    /// <summary>The headers to send (without Host), including Authorization.</summary>
    public static Dictionary<string, string> SignHeaders(
        string method,
        Uri url,
        string region,
        string service,
        AwsCredentials credentials,
        IReadOnlyDictionary<string, string> headers,
        string payloadHash,
        DateTimeOffset now)
    {
        var stamp = AmzDate(now);
        var result = headers.ToDictionary(h => h.Key.ToLowerInvariant(), h => h.Value, StringComparer.Ordinal);
        result["x-amz-date"] = stamp;
        result["x-amz-content-sha256"] = payloadHash;
        if (!string.IsNullOrEmpty(credentials.SessionToken))
        {
            result["x-amz-security-token"] = credentials.SessionToken;
        }

        var all = new Dictionary<string, string>(result, StringComparer.Ordinal) { ["host"] = url.Authority };
        var signed = all.Keys.Order(StringComparer.Ordinal).ToList();
        var (signature, scope) = Sign(CanonicalRequest(method, url, all, signed, payloadHash), credentials, region, service, stamp);
        result["authorization"] = $"{Algorithm} Credential={credentials.AccessKeyId}/{scope},SignedHeaders={string.Join(';', signed)},Signature={signature}";
        return result;
    }

    private static (string Signature, string Scope) Sign(string canonical, AwsCredentials credentials, string region, string service, string stamp)
    {
        var date8 = stamp[..8];
        var scope = $"{date8}/{region}/{service}/aws4_request";
        var toSign = $"{Algorithm}\n{stamp}\n{scope}\n{Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(canonical)))}";
        var key = SigningKey(credentials.SecretAccessKey, date8, region, service);
        return (Convert.ToHexStringLower(Hmac(key, toSign)), scope);
    }

    private static byte[] Hmac(byte[] key, string data) => HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(data));

    private static List<(string Name, string Value)> QueryOf(Uri url)
    {
        var list = new List<(string Name, string Value)>();
        foreach (var part in url.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var eq = part.IndexOf('=', StringComparison.Ordinal);
            var name = eq < 0 ? part : part[..eq];
            var value = eq < 0 ? string.Empty : part[(eq + 1)..];
            list.Add((Uri.UnescapeDataString(name), Uri.UnescapeDataString(value)));
        }

        return list;
    }

    private static string CanonicalQuery(IEnumerable<(string Name, string Value)> query)
        => string.Join('&', query
            .Select(p => (Name: UriEncode(p.Name, true), Value: UriEncode(p.Value, true)))
            .OrderBy(p => p.Name, StringComparer.Ordinal)
            .ThenBy(p => p.Value, StringComparer.Ordinal)
            .Select(p => p.Name + "=" + p.Value));
}
