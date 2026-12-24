using System;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Text;
using Jellyfin.Dousha.Storage;
using Xunit;

namespace Jellyfin.Dousha.Tests.Storage;

public static class SigV4Tests
{
    private const string Host = "examplebucket.s3.amazonaws.com";

    private static readonly AwsCredentials _credentials = new("AKIAIOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", null);
    private static readonly DateTimeOffset _now = new(2013, 5, 24, 0, 0, 0, TimeSpan.Zero);
    private static readonly Uri _url = new($"https://{Host}/test.txt");

    [Fact]
    public static void Presigned_get_matches_the_vector()
        => Assert.Equal(
            $"https://{Host}/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
            SigV4.Presign("GET", _url, "us-east-1", "s3", _credentials, 86400, _now));

    [Fact]
    public static void Header_signed_get_with_range_matches_the_vector()
    {
        var headers = SigV4.SignHeaders("GET", _url, "us-east-1", "s3", _credentials, new Dictionary<string, string> { ["range"] = "bytes=0-9" }, SigV4.EmptySha256, _now);

        Assert.Equal(
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
            headers["authorization"]);
        Assert.False(headers.ContainsKey("host"));
    }

    [Fact]
    public static void Header_signed_put_with_special_key_matches_the_vector()
    {
        var url = new Uri($"https://{Host}/{SigV4.UriEncode("test$file.text", false)}");
        var payload = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("Welcome to Amazon S3.")));
        var headers = SigV4.SignHeaders(
            "PUT",
            url,
            "us-east-1",
            "s3",
            _credentials,
            new Dictionary<string, string> { ["date"] = "Fri, 24 May 2013 00:00:00 GMT", ["x-amz-storage-class"] = "REDUCED_REDUNDANCY" },
            payload,
            _now);

        Assert.EndsWith("Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd", headers["authorization"], StringComparison.Ordinal);
    }

    [Fact]
    public static void Signing_key_matches_the_vector()
        => Assert.Equal(
            "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d",
            Convert.ToHexStringLower(SigV4.SigningKey("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20120215", "us-east-1", "iam")));

    [Fact]
    public static void Encoding_token_and_expiry()
    {
        Assert.Equal("a%20b/c~d%2Ae", SigV4.UriEncode("a b/c~d*e", false));
        Assert.Equal("a%2Fb", SigV4.UriEncode("a/b", true));
        Assert.Equal("%E4%B8%AD", SigV4.UriEncode("\u4e2d", false));
        Assert.Contains("X-Amz-Security-Token=tok%2F%2B%3D", SigV4.Presign("GET", _url, "us-east-1", "s3", _credentials with { SessionToken = "tok/+=" }, 60, _now), StringComparison.Ordinal);
        Assert.Contains("X-Amz-Expires=604800", SigV4.Presign("GET", _url, "us-east-1", "s3", _credentials, 10_000_000, _now), StringComparison.Ordinal);
        Assert.DoesNotContain(_credentials.SecretAccessKey, _credentials.ToString(), StringComparison.Ordinal);
    }
}
