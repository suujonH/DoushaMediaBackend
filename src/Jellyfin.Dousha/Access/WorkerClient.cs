using System;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Net;

namespace Jellyfin.Dousha.Access;

public sealed record WorkerGrant(string Ticket, string UserId, string StorageId, string Prefix, long ExpiresAt);

/// <summary>The Worker's admin routes for grants.</summary>
public sealed class WorkerClient
{
    private static readonly JsonSerializerOptions _json = new(JsonSerializerDefaults.Web);

    private readonly IHttpClientFactory _http;

    public WorkerClient(IHttpClientFactory http)
    {
        _http = http;
    }

    public Task GrantAsync(WorkerConfig worker, WorkerGrant grant, CancellationToken cancellationToken)
        => PostAsync(worker, "/admin/v1/grants", new { grants = new[] { grant } }, cancellationToken);

    public Task RevokeAsync(WorkerConfig worker, Revocation revocation, CancellationToken cancellationToken)
        => PostAsync(worker, "/admin/v1/revoke", revocation, cancellationToken);

    private async Task PostAsync<T>(WorkerConfig worker, string path, T body, CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(worker.Url.TrimEnd('/') + path));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", worker.Secret);
        request.Content = JsonContent.Create(body, options: _json);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        using var response = await _http.CreateClient(NamedClient.Default).SendAsync(request, timeout.Token).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
    }
}
