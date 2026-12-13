// Locates build tools without installing anything: they are borrowed from DoushaMediaWeb's node_modules.
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVER_ROOT = fileURLToPath(new URL('..', import.meta.url));

const hasPackage = (dir) => existsSync(join(dir, 'package.json'));

export function findPackage(name) {
  // 1. explicit override
  const override = process.env.DOUSHA_NODE_MODULES;
  if (override) {
    const dir = join(override, name);
    if (hasPackage(dir)) return dir;
  }
  // 2. hoisted copy in the sibling Web project
  const webModules = join(SERVER_ROOT, '../../DoushaMediaWeb/node_modules');
  const direct = join(webModules, name);
  if (hasPackage(direct)) return direct;
  // 3. pnpm store: .pnpm/<name with / -> +>@<version>/node_modules/<name>; newest version wins
  const store = join(webModules, '.pnpm');
  if (existsSync(store)) {
    const prefix = name.replace('/', '+') + '@';
    const candidates = readdirSync(store)
      .filter((d) => d.startsWith(prefix))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    for (let i = candidates.length - 1; i >= 0; i--) {
      const dir = join(store, candidates[i], 'node_modules', name);
      if (hasPackage(dir)) return dir;
    }
  }
  throw new Error(`找不到 ${name}：请设置 DOUSHA_NODE_MODULES 指向含 ${name} 的 node_modules 目录`);
}

export function findTypesRoot() {
  return dirname(findPackage('@types/node'));
}
