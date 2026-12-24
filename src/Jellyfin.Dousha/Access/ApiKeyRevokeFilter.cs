using System;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc.Filters;

namespace Jellyfin.Dousha.Access;

/// <summary>Deleting an API key raises no event, so the route is watched instead.</summary>
public sealed class ApiKeyRevokeFilter : IAsyncActionFilter
{
    private readonly AccessRevoker _revoker;

    public ApiKeyRevokeFilter(AccessRevoker revoker)
    {
        _revoker = revoker;
    }

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        var executed = await next().ConfigureAwait(false);
        if (executed.Exception is null
            && HttpMethodIsDelete(context)
            && string.Equals(context.ActionDescriptor.AttributeRouteInfo?.Template, "Auth/Keys/{key}", StringComparison.OrdinalIgnoreCase)
            && context.ActionArguments.TryGetValue("key", out var value)
            && value is string key)
        {
            _revoker.RevokeToken(key);
        }
    }

    private static bool HttpMethodIsDelete(ActionExecutingContext context)
        => string.Equals(context.HttpContext.Request.Method, "DELETE", StringComparison.OrdinalIgnoreCase);
}
