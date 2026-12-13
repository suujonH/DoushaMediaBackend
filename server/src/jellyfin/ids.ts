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

export const Ids = { n, parse };
