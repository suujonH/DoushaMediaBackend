using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Data.Events.Users;
using Jellyfin.Data.Queries;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Entities.Security;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Dousha.Access;
using Jellyfin.Dousha.Tests.Playback;
using Jellyfin.Dousha.Tests.Storage;
using MediaBrowser.Controller.Devices;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Security;
using MediaBrowser.Model.Querying;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using Xunit;

namespace Jellyfin.Dousha.Tests.Access;

public sealed class AccessTests : IDisposable
{
    private readonly TempDatabase _db = new();
    private readonly FakeConfig _config = new();
    private readonly FakeHttp _http = new();
    private readonly User _user = new("u", "auth", "reset");
    private readonly Mock<IDeviceManager> _devices = new();
    private readonly Mock<IUserManager> _users = new();
    private readonly Mock<ILibraryManager> _library = new();
    private readonly Mock<IMediaIndex> _index = new();
    private readonly TicketStore _tickets;
    private readonly AccessRevoker _revoker;
    private readonly WorkerGrants _grants;
    private bool _hasDevice = true;

    public AccessTests()
    {
        _config.Set(StorageAccess.Worker);
        _tickets = new TicketStore(_db.Database);
        _revoker = new AccessRevoker(_db.Database, _tickets);
        _grants = new WorkerGrants(_tickets, _revoker, new WorkerClient(_http), NullLogger<WorkerGrants>.Instance);
        _users.Setup(u => u.GetUserById(_user.Id)).Returns(_user);
        _devices.Setup(d => d.GetDevices(It.IsAny<DeviceQuery>()))
            .Returns(() => new QueryResult<Device>(_hasDevice ? [new Device(_user.Id, "app", "1", "name", "id")] : []));
        _devices.Setup(d => d.CanAccessDevice(_user, "id")).Returns(true);
        _index.Setup(i => i.ItemsAt("s1", It.IsAny<string>())).Returns([]);
        _index.Setup(i => i.ItemsAt("s1", Media.Prefix)).Returns([Media.Entry.ItemId]);
        _library.Setup(l => l.GetItemById<BaseItem>(Media.Entry.ItemId, _user)).Returns(new Video());
    }

    public void Dispose()
    {
        _revoker.Dispose();
        _http.Dispose();
        _db.Dispose();
    }

    private async Task<int> Authorize(string ticket, string secret = "worker-secret", string prefix = Media.Prefix)
    {
        var controller = new AuthorizeController(
            _config, _index.Object, _tickets, _revoker, _grants, _devices.Object, _users.Object, _library.Object, Mock.Of<IAuthenticationManager>())
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        controller.Request.Headers.Authorization = "Bearer " + secret;
        var result = await controller.Authorize(new AuthorizeRequest(ticket, "s1", prefix), TestContext.Current.CancellationToken);
        return result switch
        {
            JsonResult => 200,
            StatusCodeResult status => status.StatusCode,
            _ => throw new InvalidOperationException()
        };
    }

    private string Issue() => _tickets.Issue("worker-secret", "tok", _user.Id);

    [Fact]
    public async Task Authorize_writes_the_grant_for_a_valid_ticket()
    {
        Assert.Equal(200, await Authorize(Issue()));

        var request = Assert.Single(_http.Requests);
        Assert.Equal("Bearer worker-secret", request.Authorization);
        Assert.Contains("\"prefix\":\"media/a/\"", request.Body, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Authorize_refuses()
    {
        var ticket = Issue();

        Assert.Equal(401, await Authorize(ticket, "wrong"));
        Assert.Equal(404, await Authorize("unknown"));
        Assert.Equal(404, await Authorize(ticket, prefix: "media/b/"));

        _user.SetPermission(PermissionKind.IsDisabled, true);
        Assert.Equal(403, await Authorize(ticket));
        _user.SetPermission(PermissionKind.IsDisabled, false);

        _library.Setup(l => l.GetItemById<BaseItem>(Media.Entry.ItemId, _user)).Returns((BaseItem?)null);
        Assert.Equal(403, await Authorize(ticket));

        _hasDevice = false;
        Assert.Equal(401, await Authorize(ticket));
        Assert.Empty(_http.Requests);
    }

    [Fact]
    public async Task A_revoke_during_the_write_wins()
    {
        var ticket = Issue();
        _http.Respond = _ =>
        {
            _hasDevice = false;
            _revoker.RevokeUser(_user.Id);
            return new HttpResponseMessage(HttpStatusCode.OK);
        };

        Assert.Equal(401, await Authorize(ticket));

        var service = Service();
        Assert.True(await service.SendNextAsync(TestContext.Current.CancellationToken));
        Assert.True(await service.SendNextAsync(TestContext.Current.CancellationToken));
        Assert.Contains(ticket, _http.Requests[^1].Body, StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_redirect_grant_overtaken_by_a_revoke_is_withdrawn()
    {
        var epoch = _revoker.Epoch;
        _revoker.RevokeAll();

        var ticket = await _grants.BeforeRedirectAsync(FakeConfig.Worker, "tok", _user.Id, "s1", Media.Prefix, epoch, TestContext.Current.CancellationToken);

        Assert.False(_revoker.IsRecent(ticket, "s1", Media.Prefix));
        Assert.Contains(ticket, _revoker.Peek()!.Value.Body.Tickets);
    }

    [Fact]
    public async Task Queued_revokes_survive_failures_and_restarts()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var ticket = Issue();
        _revoker.RevokeToken("tok");
        _http.Respond = _ => new HttpResponseMessage(HttpStatusCode.BadGateway);

        Assert.False(await Service().SendNextAsync(cancellationToken));
        using var restarted = new AccessRevoker(_db.Database, _tickets);
        Assert.Equal([ticket], restarted.Peek()!.Value.Body.Tickets);

        _http.Respond = _ => new HttpResponseMessage(HttpStatusCode.OK);
        Assert.True(await Service().SendNextAsync(cancellationToken));
        Assert.Null(await Service().SendNextAsync(cancellationToken));
        Assert.Equal("https://worker.example/admin/v1/revoke", _http.Requests[^1].Url);
        Assert.Contains("\"tickets\":[\"" + ticket, _http.Requests[^1].Body, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Events_queue_revokes_and_drop_memory()
    {
        Issue();
        Assert.True(_revoker.Remember("t", "s1", Media.Prefix, _revoker.Epoch));
        var service = Service();
        await service.StartAsync(TestContext.Current.CancellationToken);
        _config.Set(StorageAccess.Worker);
        Assert.False(_revoker.IsRecent("t", "s1", Media.Prefix));
        await service.StopAsync(TestContext.Current.CancellationToken);

        await new UserRevocationConsumer(_revoker).OnEvent(new UserPasswordChangedEventArgs(_user));

        Assert.Equal([_user.Id.ToString("N")], _revoker.Peek()!.Value.Body.UserIds);
    }

    private RevocationService Service()
        => new(_revoker, new WorkerClient(_http), _config, _users.Object, _devices.Object, NullLogger<RevocationService>.Instance);
}
