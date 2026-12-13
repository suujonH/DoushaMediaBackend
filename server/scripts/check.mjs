import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SERVER_ROOT, findPackage, findTypesRoot } from './tools.mjs';

// typeRoots points @types/node at the borrowed install; the file is generated and git-ignored.
const typeRoot = findTypesRoot().replaceAll('\\', '/');
writeFileSync(
  join(SERVER_ROOT, 'tsconfig.check.json'),
  JSON.stringify({ extends: './tsconfig.json', compilerOptions: { typeRoots: [typeRoot] } }),
);
const result = spawnSync(
  process.execPath,
  [join(findPackage('typescript'), 'bin', 'tsc'), '-p', 'tsconfig.check.json'],
  { cwd: SERVER_ROOT, stdio: 'inherit' },
);
process.exit(result.status ?? 1);
