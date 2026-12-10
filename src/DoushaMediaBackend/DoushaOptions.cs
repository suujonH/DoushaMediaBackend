namespace DoushaMediaBackend;

public sealed class DoushaOptions
{
    public const string Section = "Dousha";

    /// <summary>Directory holding catalog.db and state.db.</summary>
    public string DataDir { get; set; } = "data";

    public string ServerName { get; set; } = "DoushaMedia";

    public string AdminUser { get; set; } = "admin";

    /// <summary>When empty and no user exists, the /Startup wizard creates the admin.</summary>
    public string AdminPassword { get; set; } = "";

    /// <summary>Optional static admin key (X-Emby-Token / api_key), e.g. for catalog publishing.</summary>
    public string ApiKey { get; set; } = "";

    /// <summary>Optional public base URL of the media bucket; overrides CatalogInfo.MediaBaseUrl and disables presigning.</summary>
    public string MediaBaseUrl { get; set; } = "";

    /// <summary>Directory of a jellyfin-web build served under /web (optional).</summary>
    public string WebDir { get; set; } = "jellyfin-web";

    /// <summary>Extra users created at startup when missing.</summary>
    public List<UserSeed> Users { get; set; } = [];

    public S3Options S3 { get; set; } = new();

    public string ResolveDataDir() => Path.GetFullPath(DataDir);

    public string ResolveWebDir() => Path.GetFullPath(WebDir, AppContext.BaseDirectory);
}

public sealed class UserSeed
{
    public string Name { get; set; } = "";
    public string Password { get; set; } = "";
    public bool IsAdmin { get; set; }
}

public sealed class S3Options
{
    public string Endpoint { get; set; } = "";
    public string Region { get; set; } = "us-east-1";
    public string Bucket { get; set; } = "";
    public string AccessKeyId { get; set; } = "";
    public string SecretAccessKey { get; set; } = "";
    public bool ForcePathStyle { get; set; } = true;
    public int PresignMinutes { get; set; } = 360;
}
