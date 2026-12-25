/** A JSON value with its object keys sorted, so equal documents serialize alike. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortedKeys((value as Record<string, unknown>)[key])]),
    );
  return value;
}

/**
 * A JSON value written the same whatever order its keys come in. A synced value comes back
 * from `jsonb` with its keys reordered, so compare it by this rather than `JSON.stringify`.
 */
export const canonicalJson = (value: unknown) => JSON.stringify(sortedKeys(value));
