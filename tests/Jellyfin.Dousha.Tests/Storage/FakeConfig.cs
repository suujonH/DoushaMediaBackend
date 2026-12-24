using System;
using System.Collections.Generic;

namespace Jellyfin.Dousha.Tests.Storage;

internal sealed class FakeConfig : IDoushaConfigStore
{
    public static readonly WorkerConfig Worker = new("https://worker.example", "worker-secret");

    public event EventHandler? Changed;

    public DoushaConfig Current { get; set; } = DoushaConfig.Empty;

    public void Set(StorageAccess access)
    {
        var storage = new StorageConfig("s1", "bucket", "s3.example", "auto", false, true, access, 60, true, "key-id", "key-secret", null);
        Current = new DoushaConfig([storage], Worker, new Dictionary<string, string?>());
        Changed?.Invoke(this, EventArgs.Empty);
    }
}
