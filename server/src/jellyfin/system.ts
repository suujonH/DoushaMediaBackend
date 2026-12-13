import type { Ctx, Handler } from '../http/context.ts';
import { empty, jellyfinJson, json } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { requireJellyfinAuth } from './auth.ts';
import { SERVER_VERSION } from './context.ts';
import { StateStore } from './state.ts';

// ---- Lenient JSON body access (clients send PascalCase or camelCase) ----

/** Reads a property case-insensitively; undefined when `obj` is not an object or has no such member. */
export function jsonProp(obj: unknown, name: string): unknown {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(obj)) if (key.toLowerCase() === wanted) return value;
  return undefined;
}

export function jsonStr(obj: unknown, name: string): string | null {
  const v = jsonProp(obj, name);
  return typeof v === 'string' ? v : null;
}

export function jsonLong(obj: unknown, name: string): number | null {
  const v = jsonProp(obj, name);
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v)) return Number(v);
  return null;
}

export function jsonBool(obj: unknown, name: string): boolean | null {
  const v = jsonProp(obj, name);
  return typeof v === 'boolean' ? v : null;
}

/** Parses the request body as JSON, or returns an empty object (empty or invalid bodies included). */
export async function jsonBody(ctx: Ctx): Promise<unknown> {
  try {
    const text = await ctx.req.text();
    return text.trim() === '' ? {} : JSON.parse(text);
  } catch {
    return {};
  }
}

const noContent = (): Response => empty(204);
export const emptyNotFound = (): Response => new Response(null, { status: 404 });
const text = (body: string, contentType: string): Response => new Response(body, { headers: { 'content-type': contentType } });

const CULTURES = [
  { Name: 'Chinese (Simplified)', DisplayName: 'Chinese (Simplified)', TwoLetterISOLanguageName: 'zh', ThreeLetterISOLanguageName: 'chi', ThreeLetterISOLanguageNames: ['chi', 'zho'] },
  { Name: 'English', DisplayName: 'English', TwoLetterISOLanguageName: 'en', ThreeLetterISOLanguageName: 'eng', ThreeLetterISOLanguageNames: ['eng'] },
  { Name: 'Japanese', DisplayName: 'Japanese', TwoLetterISOLanguageName: 'ja', ThreeLetterISOLanguageName: 'jpn', ThreeLetterISOLanguageNames: ['jpn'] },
];

async function publicInfo(ctx: Ctx): Promise<Response> {
  const state = new StateStore(ctx.deps.db, ctx.deps.now);
  const [id, wizard] = await Promise.all([state.getServerId(), state.hasAdmin()]);
  return jellyfinJson({
    LocalAddress: ctx.url.origin,
    ServerName: ctx.deps.serverName,
    Version: SERVER_VERSION,
    ProductName: 'Jellyfin Server',
    OperatingSystem: 'Linux',
    Id: id,
    StartupWizardCompleted: wizard,
  });
}

async function systemInfo(ctx: Ctx): Promise<Response> {
  const state = new StateStore(ctx.deps.db, ctx.deps.now);
  const [id, wizard] = await Promise.all([state.getServerId(), state.hasAdmin()]);
  return jellyfinJson({
    LocalAddress: ctx.url.origin,
    ServerName: ctx.deps.serverName,
    Version: SERVER_VERSION,
    ProductName: 'Jellyfin Server',
    OperatingSystem: 'Linux',
    OperatingSystemDisplayName: 'Linux',
    Id: id,
    StartupWizardCompleted: wizard,
    PackageName: 'dousha',
    HasPendingRestart: false,
    IsShuttingDown: false,
    SupportsLibraryMonitor: false,
    WebSocketPortNumber: 443,
    CompletedInstallations: [],
    CanSelfRestart: false,
    CanLaunchWebBrowser: false,
    HasUpdateAvailable: false,
    TranscodingTempPath: '',
    CastReceiverApplications: [],
    LogPath: '',
    InternalMetadataPath: '',
    CachePath: '',
    ProgramDataPath: '',
    ItemsByNamePath: '',
    WebPath: '',
    EncoderLocation: 'NotFound',
    SystemArchitecture: 'X64',
  });
}

export function registerSystemRoutes(router: Router<Handler>): void {
  router.add('GET', '/system/info/public', publicInfo);
  router.add('GET', '/system/info', requireJellyfinAuth(systemInfo));
  router.add(['GET', 'POST'], '/system/ping', () => text('"Jellyfin Server"', 'application/json'));
  // The server is only reachable through the proxy; there is no local network to tell apart.
  router.add('GET', '/system/endpoint', requireJellyfinAuth(() => jellyfinJson({ IsLocal: false, IsInNetwork: true })));

  router.add('GET', '/branding/configuration', () => jellyfinJson({ LoginDisclaimer: '', CustomCss: '', SplashscreenEnabled: false }));
  router.add('GET', '/branding/css', () => text('', 'text/css'));
  router.add('GET', '/branding/css.css', () => text('', 'text/css'));
  router.add('GET', '/quickconnect/enabled', () => json(false));

  // Localization data used by client settings screens.
  router.add('GET', '/localization/cultures', () => jellyfinJson(CULTURES));
  router.add('GET', '/localization/countries', () => jellyfinJson([]));
  router.add('GET', '/localization/parentalratings', () => jellyfinJson([]));
  router.add('GET', '/localization/options', () => jellyfinJson([
    { Name: '中文（简体）', Value: 'zh-CN' },
    { Name: 'English', Value: 'en-US' },
  ]));

  // Admin-side endpoints that clients probe; this server has no plugins or dashboard.
  router.add('GET', '/plugins', requireJellyfinAuth(() => jellyfinJson([])));
  router.add('GET', '/web/configurationpages', requireJellyfinAuth(() => jellyfinJson([])));
  router.add('GET', '/system/configuration', requireJellyfinAuth(() => jellyfinJson({
    EnableMetrics: false,
    UICulture: 'zh-CN',
    ServerName: 'DoushaMedia',
    MinResumePct: 5,
    MaxResumePct: 90,
    MinResumeDurationSeconds: 300,
    EnableFolderView: false,
    DisplaySpecialsWithinSeasons: true,
    EnableExternalContentInSuggestions: false,
    QuickConnectAvailable: false,
    CastReceiverApplications: [],
  })));

  registerStartup(router);
}

// Minimal first-run wizard: only creating the first (admin) user does anything.
function registerStartup(router: Router<Handler>): void {
  router.add('GET', '/startup/configuration', () => jellyfinJson({ UICulture: 'zh-CN', MetadataCountryCode: 'CN', PreferredMetadataLanguage: 'zh' }));
  router.add('POST', '/startup/configuration', noContent);
  router.add('POST', '/startup/remoteaccess', noContent);
  router.add('POST', '/startup/complete', noContent);

  router.add('GET', '/startup/user', async ctx => {
    if (await new StateStore(ctx.deps.db, ctx.deps.now).hasAdmin()) return new Response(null, { status: 403 });
    return jellyfinJson({ Name: ctx.deps.secret('ADMIN_USER') || 'admin', Password: '' });
  });

  router.add('POST', '/startup/user', async ctx => {
    const state = new StateStore(ctx.deps.db, ctx.deps.now);
    if (await state.hasAdmin()) return new Response(null, { status: 403 });
    const body = await jsonBody(ctx);
    const name = jsonStr(body, 'Name');
    const password = jsonStr(body, 'Password');
    if (name === null || name.trim() === '') return json('Name is required', 400);
    await state.createUser(name.trim(), password, true);
    return noContent();
  });
}
