using System;

namespace Jellyfin.Dousha;

/// <summary>Pushed items have no file: their path is dousha://&lt;kind&gt;/&lt;id&gt;, which Jellyfin treats as remote.</summary>
public static class DoushaPath
{
    public const string Scheme = "dousha://";

    public static string For(string kind, string id) => Scheme + kind + "/" + id;

    public static bool Is(string? path) => path is not null && path.StartsWith(Scheme, StringComparison.OrdinalIgnoreCase);
}
