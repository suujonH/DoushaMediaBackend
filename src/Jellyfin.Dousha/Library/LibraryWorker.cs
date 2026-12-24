using System;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Dousha.Sync;
using MediaBrowser.Controller;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Dousha.Library;

/// <summary>Applies pushed changes: at startup, debounced after each change, one run at a time, retried on failure.</summary>
public sealed class LibraryWorker : BackgroundService
{
    private static readonly TimeSpan _debounce = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan _firstRetry = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan _lastRetry = TimeSpan.FromMinutes(10);

    private readonly SemaphoreSlim _signal = new(1);
    private readonly SyncStore _sync;
    private readonly IDoushaConfigStore _config;
    private readonly LibraryApplier _applier;
    private readonly IServerApplicationHost _host;
    private readonly ILogger<LibraryWorker> _logger;

    public LibraryWorker(SyncStore sync, IDoushaConfigStore config, LibraryApplier applier, IServerApplicationHost host, ILogger<LibraryWorker> logger)
    {
        _sync = sync;
        _config = config;
        _applier = applier;
        _host = host;
        _logger = logger;
        _sync.Applied += OnChanged;
        _config.Changed += OnChanged;
    }

    public override void Dispose()
    {
        _sync.Applied -= OnChanged;
        _config.Changed -= OnChanged;
        _signal.Dispose();
        base.Dispose();
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!_host.CoreStartupHasCompleted)
        {
            await Task.Delay(500, stoppingToken).ConfigureAwait(false);
        }

        var retry = Timeout.InfiniteTimeSpan;
        var backoff = _firstRetry;
        while (!stoppingToken.IsCancellationRequested)
        {
            await _signal.WaitAsync(retry, stoppingToken).ConfigureAwait(false);
            await Task.Delay(_debounce, stoppingToken).ConfigureAwait(false);
            while (_signal.Wait(0, stoppingToken))
            {
                // Drain: one run covers everything pushed so far.
            }

            var complete = false;
            try
            {
                complete = await _applier.ApplyAsync(stoppingToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                _logger.LogError(ex, "Applying the pushed library failed");
            }

            retry = complete ? Timeout.InfiniteTimeSpan : backoff;
            backoff = complete ? _firstRetry : TimeSpan.FromTicks(Math.Min(backoff.Ticks * 2, _lastRetry.Ticks));
        }
    }

    private void OnChanged(object? sender, EventArgs e)
    {
        try
        {
            _signal.Release();
        }
        catch (ObjectDisposedException)
        {
            // Stopping.
        }
    }
}
