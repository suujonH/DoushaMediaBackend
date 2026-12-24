using System;
using System.Collections.Generic;

namespace Jellyfin.Dousha.Sync;

/// <summary>An error answered as {"error": message, ...extra}.</summary>
public sealed class SyncException : Exception
{
    public SyncException(int status, string message, IReadOnlyDictionary<string, object>? extra = null)
        : base(message)
    {
        Status = status;
        Extra = extra;
    }

    public int Status { get; }

    public IReadOnlyDictionary<string, object>? Extra { get; }

    public static SyncException BadRequest(string message) => new(400, message);
}
