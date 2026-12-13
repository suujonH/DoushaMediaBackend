// Builds dist/worker (Cloudflare bundle), dist/dousha-backend-worker.zip and dist/node/server.mjs.
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SERVER_ROOT, findPackage } from './scripts/tools.mjs';

process.chdir(SERVER_ROOT);

try {
  const esbuild = createRequire(import.meta.url)(join(findPackage('esbuild'), 'lib', 'main.js'));

  const args = process.argv.slice(2);
  const webIndex = args.indexOf('--web');
  const webDir = webIndex >= 0 ? args[webIndex + 1] : null;
  if (webIndex >= 0 && !webDir) throw new Error('--web 需要指定目录');

  for (const entry of ['src/worker.ts', 'src/node.ts']) {
    if (!existsSync(entry)) throw new Error(`入口 ${entry} 尚不存在，无法构建（需要后续条目先完成）`);
  }

  for (const p of ['dist/worker', 'dist/node', 'dist/dousha-backend-worker.zip']) {
    rmSync(p, { recursive: true, force: true });
  }

  // Single-file ES module without node: imports; platform 'neutral' makes stray node imports fail the build.
  await esbuild.build({
    entryPoints: ['src/worker.ts'], outfile: 'dist/worker/worker.js', bundle: true, format: 'esm',
    platform: 'neutral', target: 'es2022', mainFields: ['module', 'main'], minify: false,
    sourcemap: false, legalComments: 'none', logLevel: 'warning',
  });

  const { SERVER_VERSION, COMPATIBILITY_DATE } = await import('./src/version.ts');
  const { SYNC_SCHEMA_VERSION } = await import('./src/sync/tables.ts');
  const manifest = JSON.stringify(
    { version: SERVER_VERSION, syncSchemaVersion: SYNC_SCHEMA_VERSION, compatibilityDate: COMPATIBILITY_DATE },
    null, 2,
  );
  writeFileSync('dist/worker/manifest.json', manifest);

  const { createZip } = await import('./scripts/zip.ts');
  const { readFileSync } = await import('node:fs');
  writeFileSync('dist/dousha-backend-worker.zip', createZip([
    { name: 'worker.js', data: readFileSync('dist/worker/worker.js') },
    { name: 'manifest.json', data: readFileSync('dist/worker/manifest.json') },
  ]));

  await esbuild.build({
    entryPoints: ['src/node.ts'], outfile: 'dist/node/server.mjs', bundle: true, format: 'esm',
    platform: 'node', target: 'node22', minify: false, logLevel: 'warning',
  });

  if (webDir) {
    if (!existsSync(join(webDir, 'index.html'))) {
      console.error('网页目录缺少 index.html');
      process.exit(1);
    }
    rmSync('dist/web', { recursive: true, force: true });
    mkdirSync('dist', { recursive: true });
    cpSync(webDir, 'dist/web', { recursive: true });
  }

  for (const f of ['dist/worker/worker.js', 'dist/worker/manifest.json', 'dist/dousha-backend-worker.zip', 'dist/node/server.mjs']) {
    console.log(`${f}  ${statSync(f).size} bytes`);
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
