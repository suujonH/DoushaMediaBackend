using System.Text.Json.Serialization;
using DoushaMediaBackend;
using DoushaMediaBackend.Auth;
using DoushaMediaBackend.Catalog;
using DoushaMediaBackend.Dousha;
using DoushaMediaBackend.Jellyfin;
using DoushaMediaBackend.State;
using DoushaMediaBackend.Storage;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Options;

var builder = WebApplication.CreateBuilder(args);

builder.Services.Configure<DoushaOptions>(builder.Configuration.GetSection(DoushaOptions.Section));
builder.Services.AddSingleton<CatalogStore>();
builder.Services.AddSingleton<StateStore>();
builder.Services.AddSingleton<AuthService>();
builder.Services.AddSingleton<ImageResizer>();
builder.Services.AddSingleton<IMediaStorage, S3MediaStorage>();
builder.Services.AddMemoryCache();
builder.Services.AddHttpClient();
builder.Services.AddCors(o => o.AddDefaultPolicy(p => p.AllowAnyOrigin().AllowAnyHeader().AllowAnyMethod()));

// Jellyfin JSON: PascalCase names, string enums, nulls omitted.
builder.Services.ConfigureHttpJsonOptions(o =>
{
    o.SerializerOptions.PropertyNamingPolicy = null;
    o.SerializerOptions.PropertyNameCaseInsensitive = true;
    o.SerializerOptions.DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull;
    o.SerializerOptions.Converters.Add(new JsonStringEnumConverter());
});

var app = builder.Build();

SeedUsers(app.Services);
_ = app.Services.GetRequiredService<CatalogStore>();

app.UseCors();
app.UseWebSockets();

// Optional jellyfin-web build under /web (official mobile apps load their UI from the server).
var options = app.Services.GetRequiredService<IOptions<DoushaOptions>>().Value;
var webDir = options.ResolveWebDir();
if (Directory.Exists(webDir))
{
    var files = new PhysicalFileProvider(webDir);
    app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = files, RequestPath = "/web" });
    app.UseStaticFiles(new StaticFileOptions { FileProvider = files, RequestPath = "/web" });
    app.MapGet("/", () => Results.Redirect("/web/"));
}
else
{
    app.MapGet("/", () => Results.Text("DoushaMedia backend"));
}

app.MapSystemEndpoints();
app.MapUserEndpoints();
app.MapLibraryEndpoints();
app.MapMediaEndpoints();
app.MapPlaystateEndpoints();
app.MapDoushaEndpoints();

app.Run();

// Creates the configured admin (and extra users) when missing; without an admin password the /Startup wizard does it.
static void SeedUsers(IServiceProvider services)
{
    var options = services.GetRequiredService<IOptions<DoushaOptions>>().Value;
    var state = services.GetRequiredService<StateStore>();
    var log = services.GetRequiredService<ILoggerFactory>().CreateLogger("Startup");

    var seeds = new List<UserSeed>(options.Users);
    if (!string.IsNullOrEmpty(options.AdminPassword))
    {
        seeds.Insert(0, new UserSeed { Name = options.AdminUser, Password = options.AdminPassword, IsAdmin = true });
    }

    foreach (var seed in seeds.Where(s => !string.IsNullOrWhiteSpace(s.Name)))
    {
        var existing = state.GetUserByName(seed.Name);
        if (existing is null)
        {
            state.CreateUser(seed.Name, seed.Password, seed.IsAdmin);
            log.LogInformation("Created user {Name}", seed.Name);
        }
        else if (seed.IsAdmin && !existing.IsAdmin)
        {
            state.SetAdmin(existing.Id, true);
        }
    }

    if (!state.HasAdmin())
    {
        log.LogWarning("No admin yet: set Dousha__AdminPassword or finish the /Startup wizard");
    }
}

public partial class Program;
