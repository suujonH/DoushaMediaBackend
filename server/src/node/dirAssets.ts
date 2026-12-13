import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import type { WebAsset, WebAssets } from '../env.ts';
import { contentType } from '../web/assets.ts';

export class DirWebAssets implements WebAssets {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = resolve(dir);
  }

  async get(path: string): Promise<WebAsset | null> {
    const full = resolve(this.dir, path);
    if (full !== this.dir && !full.startsWith(this.dir + sep)) return null;
    try {
      const data = await readFile(full);
      const body = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
      return { body, contentType: contentType(path) };
    } catch {
      return null;
    }
  }
}
