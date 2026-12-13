import { md5 } from '../util/md5.ts';
// Jellyfin ids are Guids in "N" format (32 lower-case hex digits, no dashes).
const HEX32 = /^[0-9a-f]{32}$/;
const DASHED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function n(id: string): string {
  return id.replaceAll('-', '').toLowerCase();
}

// Accepts the N and D formats (also with braces or parentheses, like Guid.TryParse); returns the N format or null.
export function parse(value: string | null | undefined): string | null {
  if (!value) return null;
  let v = value.trim().toLowerCase();
  if ((v.startsWith('{') && v.endsWith('}')) || (v.startsWith('(') && v.endsWith(')'))) v = v.slice(1, -1);
  if (HEX32.test(v)) return v;
  if (DASHED.test(v)) return v.replaceAll('-', '');
  return null;
}

// N format -> hyphenated form (the key format of the catalog maps).
export function dashed(id: string): string {
  const v = n(id);
  return `${v.slice(0, 8)}-${v.slice(8, 12)}-${v.slice(12, 16)}-${v.slice(16, 20)}-${v.slice(20)}`;
}

// Deterministic id for names (genres, studios, people), identical to C# Ids.ForName:
// new Guid(MD5(kind + ":" + lower(name))).ToString("N"). Guid(byte[]) is mixed endian.
export function forName(kind: string, name: string): string {
  const b = md5(new TextEncoder().encode(kind + ':' + name.toLowerCase()));
  const h = (i: number): string => b[i]!.toString(16).padStart(2, '0');
  const order = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
  return order.map(h).join('');
}

export const Ids = { n, parse, dashed, forName };
