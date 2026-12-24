using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using MediaBrowser.Controller.Security;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Dousha.Sync;

/// <summary>Base of the routes the manager calls: API key auth, camelCase JSON and {"error"} answers.</summary>
[AllowAnonymous]
[ApiExplorerSettings(IgnoreApi = true)]
[ApiKeyAuth]
[ManagerErrors]
public abstract class ManagerApiController : ControllerBase
{
    private static readonly JsonSerializerOptions _json = new(JsonSerializerDefaults.Web);

    internal static ContentResult Answer(object value, int status = 200)
        => new() { Content = JsonSerializer.Serialize(value, _json), ContentType = "application/json", StatusCode = status };

    private protected async Task<JsonDocument> ReadBody()
    {
        var document = await JsonDocument.ParseAsync(Request.Body, default, HttpContext.RequestAborted).ConfigureAwait(false);
        if (document.RootElement.ValueKind != JsonValueKind.Object)
        {
            document.Dispose();
            throw SyncException.BadRequest("请求体格式错误");
        }

        return document;
    }

    private protected static string? OptionalString(JsonElement body, string name)
    {
        if (!body.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        return value.ValueKind == JsonValueKind.String ? value.GetString() : throw SyncException.BadRequest($"{name} 格式错误");
    }

    /// <summary>Only Jellyfin API keys count, never a user's access token.</summary>
    [AttributeUsage(AttributeTargets.Class)]
    private sealed class ApiKeyAuthAttribute : Attribute, IAsyncAuthorizationFilter
    {
        public async Task OnAuthorizationAsync(AuthorizationFilterContext context)
        {
            var header = context.HttpContext.Request.Headers.Authorization.ToString();
            if (header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            {
                var token = Encoding.UTF8.GetBytes(header[7..].Trim());
                var keys = await context.HttpContext.RequestServices.GetRequiredService<IAuthenticationManager>().GetApiKeys().ConfigureAwait(false);
                if (token.Length > 0 && keys.Any(k => CryptographicOperations.FixedTimeEquals(token, Encoding.UTF8.GetBytes(k.AccessToken))))
                {
                    return;
                }
            }

            context.Result = Answer(new { error = "管理授权无效" }, 401);
        }
    }

    [AttributeUsage(AttributeTargets.Class)]
    private sealed class ManagerErrorsAttribute : ExceptionFilterAttribute
    {
        public override void OnException(ExceptionContext context)
        {
            var (status, message) = context.Exception switch
            {
                SyncException e => (e.Status, e.Message),
                JsonException => (400, "请求体格式错误"),
                ArgumentException e => (400, e.Message),
                _ => (0, string.Empty)
            };
            if (status == 0)
            {
                return;
            }

            var body = new Dictionary<string, object> { ["error"] = message };
            foreach (var (key, value) in (context.Exception as SyncException)?.Extra ?? new Dictionary<string, object>())
            {
                body[key] = value;
            }

            context.Result = Answer(body, status);
            context.ExceptionHandled = true;
        }
    }
}
