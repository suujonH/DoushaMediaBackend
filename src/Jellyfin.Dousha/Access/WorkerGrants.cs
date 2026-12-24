using System;
using System.Globalization;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Dousha.Access;

/// <summary>Writes grants to the Worker.</summary>
public sealed class WorkerGrants
{
    private static readonly TimeSpan _lifetime = TimeSpan.FromHours(24);

    private readonly TicketStore _tickets;
    private readonly AccessRevoker _revoker;
    private readonly WorkerClient _client;
    private readonly ILogger<WorkerGrants> _logger;
    private readonly TimeProvider _time;

    public WorkerGrants(TicketStore tickets, AccessRevoker revoker, WorkerClient client, ILogger<WorkerGrants> logger, TimeProvider? time = null)
    {
        _tickets = tickets;
        _revoker = revoker;
        _client = client;
        _logger = logger;
        _time = time ?? TimeProvider.System;
    }

    /// <summary>The ticket for a redirect. Read <paramref name="epoch"/> before checking the user's access.</summary>
    public async Task<string> BeforeRedirectAsync(WorkerConfig worker, string accessToken, Guid userId, string storageId, string prefix, long epoch, CancellationToken cancellationToken)
    {
        var ticket = _tickets.Issue(worker.Secret, accessToken, userId);
        if (_revoker.IsRecent(ticket, storageId, prefix))
        {
            return ticket;
        }

        try
        {
            await WriteAsync(worker, ticket, userId, storageId, prefix, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is HttpRequestException || (ex is OperationCanceledException && !cancellationToken.IsCancellationRequested))
        {
            // The Worker asks back through /dousha/v1/authorize.
            _logger.LogWarning("Could not write a grant to the Worker: {Error}", ex.GetType().Name);
            return ticket;
        }

        if (!_revoker.Remember(ticket, storageId, prefix, epoch))
        {
            // A revoke overtook this write: withdraw it and let the Worker ask again.
            _revoker.RevokeTicket(ticket);
        }

        return ticket;
    }

    public async Task<long> WriteAsync(WorkerConfig worker, string ticket, Guid userId, string storageId, string prefix, CancellationToken cancellationToken)
    {
        var expiresAt = (_time.GetUtcNow() + _lifetime).ToUnixTimeMilliseconds();
        var grant = new WorkerGrant(ticket, userId.ToString("N", CultureInfo.InvariantCulture), storageId, prefix, expiresAt);
        await _client.GrantAsync(worker, grant, cancellationToken).ConfigureAwait(false);
        return expiresAt;
    }
}
