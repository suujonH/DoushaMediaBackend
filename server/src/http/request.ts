import { BadRequest } from './errors.ts';

export class Query {
  private readonly map = new Map<string, string[]>();

  constructor(params: URLSearchParams) {
    for (const [name, value] of params) {
      const key = name.toLowerCase();
      const list = this.map.get(key);
      if (list) list.push(value);
      else this.map.set(key, [value]);
    }
  }

  get(name: string): string | null {
    return this.map.get(name.toLowerCase())?.[0] ?? null;
  }

  getAll(name: string): string[] {
    return [...(this.map.get(name.toLowerCase()) ?? [])];
  }

  has(name: string): boolean {
    return this.map.has(name.toLowerCase());
  }
}

export async function readJson(request: Request): Promise<unknown> {
  try {
    const text = await request.text();
    if (text.trim() === '') throw new Error('empty');
    return JSON.parse(text);
  } catch {
    throw new BadRequest('请求体不是有效的 JSON');
  }
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const m = /^\s*bearer\s+(.*)$/i.exec(header);
  const token = m?.[1].trim();
  return token ? token : null;
}
