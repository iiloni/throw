const UNITS = ['bytes', 'KB', 'MB', 'GB', 'TB'];

/** A size as people read it: `812 bytes`, `4.2 MB`. */
export function formatSize(bytes: number) {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1);
  return `${String(rounded).replace(/\.0$/, '')} ${UNITS[unit]}`;
}
