type Position<Nullable extends boolean> = [Nullable extends true ? number | null : number, number, string];

export function valid(ok: unknown): asserts ok {
  if (!ok) throw Error('INVALID_INPUT');
}

export function fields(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  valid(value && typeof value === 'object' && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value))
    && required.every(key => Object.hasOwn(value, key)));
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    valid(typeof key === 'string' && (required.includes(key) || optional.includes(key))
      && property?.enumerable && 'value' in property && property.value !== undefined);
  }
}

export async function digest(values: readonly (string | number | null | boolean)[]) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(values))));
  return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
}

// The tag prevents accidental cursor reuse across accounts, views or articles.
// It confers no access. Every page independently rechecks the SQL predicates.
export async function socialPage<Nullable extends boolean = false>(
  options: unknown, scope: readonly string[], maximum = 50, nullable?: Nullable,
) {
  fields(options, ['numItems', 'cursor'], ['maximumRowsRead', 'maximumBytesRead']);
  const {numItems: limit, cursor, maximumRowsRead: rows, maximumBytesRead: bytes} = options;
  const bounded = (x: unknown, max: number): x is number =>
    typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= max;
  valid(bounded(limit, maximum) && (rows === undefined || bounded(rows, maximum * 2))
    && (bytes === undefined || bounded(bytes, 1_000_000)));

  async function encode(values: Position<Nullable>) {
    const tag = await digest(['social', ...scope, ...values]);
    return btoa(JSON.stringify([...values, tag])).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }
  let position: [] | Position<Nullable> = [];
  if (cursor !== null) {
    valid(typeof cursor === 'string' && /^[a-zA-Z0-9_-]{1,560}$/.test(cursor));
    let parts: unknown;
    try {
      parts = JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/')));
    } catch {
      throw Error('INVALID_INPUT');
    }
    valid(Array.isArray(parts) && parts.length === 4);
    const [timestamp, creation, id] = parts;
    valid((Number.isSafeInteger(timestamp) || (nullable && timestamp === null))
      && Number.isFinite(creation) && Math.abs(creation) <= Number.MAX_SAFE_INTEGER
      && typeof id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(id));
    position = [timestamp, creation, id];
    valid(await encode(position) === cursor);
  }
  async function finish<T>(page: T[], last: Position<Nullable> | null) {
    return {page, isDone: last === null, continueCursor: last ? await encode(last) : ''};
  }
  return {limit, position, finish};
}
