/** JSON.stringify that drops null/undefined object members but keeps nulls inside arrays. */
export function stringifyOmitNull(value: unknown): string {
  let root = true;
  const text = JSON.stringify(value, function (this: unknown, _key: string, v: unknown) {
    if (root) {
      root = false; // the first call is the synthetic wrapper holding the root value
      return v;
    }
    if ((v === null || v === undefined) && this !== null && typeof this === 'object' && !Array.isArray(this)) {
      return undefined;
    }
    return v;
  });
  return text;
}
