using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Net;

namespace Jellyfin.Dousha.Storage;

public sealed class ObjectReader : IObjectReader
{
    private readonly IHttpClientFactory _http;
    private readonly IServiceProvider _services;
    private readonly TimeProvider _time;

    // The config store is resolved late: it may itself depend on services that read objects.
    public ObjectReader(IHttpClientFactory http, IServiceProvider services, TimeProvider? time = null)
    {
        _http = http;
        _services = services;
        _time = time ?? TimeProvider.System;
    }

    public async Task<Stream?> OpenAsync(StorageConfig storage, string key, CancellationToken cancellationToken)
    {
        using var request = Request(storage, key);
        var client = _http.CreateClient(NamedClient.Default);
        var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
        if (response.IsSuccessStatusCode)
        {
            return await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        }

        using (response)
        {
            return response.StatusCode == HttpStatusCode.NotFound
                ? null
                : throw new HttpRequestException($"Storage {storage.Id} read failed", null, response.StatusCode);
        }
    }

    private HttpRequestMessage Request(StorageConfig storage, string key)
    {
        if (storage.Access == StorageAccess.Worker)
        {
            var config = (IDoushaConfigStore?)_services.GetService(typeof(IDoushaConfigStore));
            var worker = config?.Current.Worker ?? throw new InvalidOperationException("No Worker configured");
            var message = new HttpRequestMessage(HttpMethod.Get, ObjectUrls.WorkerObject(worker, storage.Id, key));
            message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", worker.Secret);
            return message;
        }

        var url = ObjectUrls.Bucket(storage, key);
        var headers = SigV4.SignHeaders(
            "GET",
            url,
            ObjectUrls.Region(storage),
            "s3",
            ObjectUrls.Credentials(storage),
            new Dictionary<string, string>(),
            SigV4.EmptySha256,
            _time.GetUtcNow());
        var request = new HttpRequestMessage(HttpMethod.Get, url);
        foreach (var (name, value) in headers)
        {
            request.Headers.TryAddWithoutValidation(name, value);
        }

        return request;
    }
}
