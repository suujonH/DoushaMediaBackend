using System;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Events;
using Jellyfin.Data.Events.Users;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Entities.Security;
using MediaBrowser.Controller.Devices;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Dousha.Access;

/// <summary>Sends queued revokes to the Worker and watches for changes that need one.</summary>
public sealed class RevocationService : BackgroundService
{
    private static readonly TimeSpan _firstDelay = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan _maxDelay = TimeSpan.FromMinutes(5);

    private readonly AccessRevoker _revoker;
    private readonly WorkerClient _client;
    private readonly IDoushaConfigStore _config;
    private readonly IUserManager _users;
    private readonly IDeviceManager _devices;
    private readonly ILogger<RevocationService> _logger;

    public RevocationService(
        AccessRevoker revoker,
        WorkerClient client,
        IDoushaConfigStore config,
        IUserManager users,
        IDeviceManager devices,
        ILogger<RevocationService> logger)
    {
        _revoker = revoker;
        _client = client;
        _config = config;
        _users = users;
        _devices = devices;
        _logger = logger;
    }

    public override Task StartAsync(CancellationToken cancellationToken)
    {
        _config.Changed += OnConfigChanged;
        _users.OnUserUpdated += OnUserUpdated;
        _devices.DeviceDeleted += OnDeviceDeleted;
        return base.StartAsync(cancellationToken);
    }

    public override Task StopAsync(CancellationToken cancellationToken)
    {
        _config.Changed -= OnConfigChanged;
        _users.OnUserUpdated -= OnUserUpdated;
        _devices.DeviceDeleted -= OnDeviceDeleted;
        return base.StopAsync(cancellationToken);
    }

    /// <summary>Sends the oldest queued revoke; null when there is nothing to send.</summary>
    internal async Task<bool?> SendNextAsync(CancellationToken cancellationToken)
    {
        if (_config.Current.Worker is not { } worker || _revoker.Peek() is not { } next)
        {
            return null;
        }

        try
        {
            await _client.RevokeAsync(worker, next.Body, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is HttpRequestException or UriFormatException
            || (ex is OperationCanceledException && !cancellationToken.IsCancellationRequested))
        {
            _logger.LogWarning("Revoking grants on the Worker failed, will retry: {Error}", ex.GetType().Name);
            return false;
        }

        _revoker.Remove(next.Id);
        return true;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var delay = _firstDelay;
        while (!stoppingToken.IsCancellationRequested)
        {
            bool? sent;
            try
            {
                sent = await SendNextAsync(stoppingToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogError(ex, "Revoke queue failed");
                sent = false;
            }

            if (sent == true)
            {
                delay = _firstDelay;
                continue;
            }

            // A new revoke or configuration ends the wait early.
            await _revoker.WaitAsync(sent is null ? Timeout.InfiniteTimeSpan : delay, stoppingToken).ConfigureAwait(false);
            if (sent == false)
            {
                delay = delay * 2 > _maxDelay ? _maxDelay : delay * 2;
            }
        }
    }

    private void OnConfigChanged(object? sender, EventArgs e) => _revoker.Invalidate();

    private void OnUserUpdated(object? sender, GenericEventArgs<User> e) => Safely(() => _revoker.RevokeUser(e.Argument.Id));

    private void OnDeviceDeleted(object? sender, GenericEventArgs<Device> e) => Safely(() => _revoker.RevokeToken(e.Argument.AccessToken));

    // Failing here must not break the user update or logout that raised the event.
    private void Safely(Action action)
    {
        try
        {
            action();
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Could not queue a revoke");
        }
    }
}

/// <summary>User changes that Jellyfin publishes through its event manager.</summary>
public sealed class UserRevocationConsumer :
    IEventConsumer<UserDeletedEventArgs>,
    IEventConsumer<UserPasswordChangedEventArgs>,
    IEventConsumer<UserLockedOutEventArgs>
{
    private readonly AccessRevoker _revoker;

    public UserRevocationConsumer(AccessRevoker revoker)
    {
        _revoker = revoker;
    }

    public Task OnEvent(UserDeletedEventArgs eventArgs)
    {
        _revoker.UserDeleted(eventArgs.Argument.Id);
        return Task.CompletedTask;
    }

    public Task OnEvent(UserPasswordChangedEventArgs eventArgs)
    {
        _revoker.RevokeUser(eventArgs.Argument.Id);
        return Task.CompletedTask;
    }

    public Task OnEvent(UserLockedOutEventArgs eventArgs)
    {
        _revoker.RevokeUser(eventArgs.Argument.Id);
        return Task.CompletedTask;
    }
}
