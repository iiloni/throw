/** Colors as styles.css writes them, measured as WCAG 2 does. For tests. */
export type Color = { r: number; g: number; b: number; alpha: number };
export type Scheme = 'light' | 'dark';

const clamp = (x: number) => Math.min(1, Math.max(0, x));
const encode = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
const decode = (x: number) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);

/** `#rrggbb` or `oklch(L C H / A)`, in sRGB from 0 to 1. */
export function parseColor(text: string): Color {
  const hex = /^#([0-9a-f]{6})$/i.exec(text.trim())?.[1];
  if (hex) {
    const channel = (at: number) => Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return { r: channel(0), g: channel(2), b: channel(4), alpha: 1 };
  }
  const parts = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(text.trim());
  if (!parts) throw new Error(`Not a color this test reads: ${text}`);
  const [L = 0, C = 0, H = 0, alpha = 1] = parts.slice(1).map((part) => Number(part ?? 1));
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const channel = (x: number) => clamp(encode(clamp(x)));
  return {
    r: channel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: channel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: channel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    alpha,
  };
}

export function toHex({ r, g, b }: Color) {
  const byte = (x: number) =>
    Math.round(x * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${byte(r)}${byte(g)}${byte(b)}`.toUpperCase();
}

/** What a translucent color looks like on an opaque one, as the browser paints it. */
export function over(top: Color, under: Color): Color {
  const mix = (a: number, b: number) => a * top.alpha + b * (1 - top.alpha);
  return { r: mix(top.r, under.r), g: mix(top.g, under.g), b: mix(top.b, under.b), alpha: 1 };
}

function luminance({ r, g, b }: Color) {
  return 0.2126 * decode(r) + 0.7152 * decode(g) + 0.0722 * decode(b);
}

export function contrast(a: Color, b: Color) {
  const [high = 0, low = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

/** A token of `:root` in one scheme, following `var()` and `light-dark()`. */
export function tokenColor(css: string, name: string, scheme: Scheme): Color {
  const value = new RegExp(`^\\s*--${name}:\\s*([^;]+);`, 'm').exec(css)?.[1]?.trim();
  if (!value) throw new Error(`styles.css has no --${name}`);
  const alias = /^var\(--([\w-]+)\)$/.exec(value)?.[1];
  if (alias) return tokenColor(css, alias, scheme);
  const pair = /^light-dark\((#\w+|oklch\([^)]*\)|\w+), (#\w+|oklch\([^)]*\)|\w+)\)$/.exec(value);
  return parseColor((scheme === 'light' ? pair?.[1] : pair?.[2]) ?? value);
}
