/**
 * The app icons and which build may wear which. Shared with `sw.ts`, so it imports nothing
 * the worker cannot load; `appIcon.ts` builds the page's preference on it.
 */

export const APP_ICONS = ['stable', 'preview', 'dev'] as const;
export type AppIcon = (typeof APP_ICONS)[number];

export function isAppIcon(value: unknown): value is AppIcon {
  return APP_ICONS.includes(value as AppIcon);
}

/** Where a build's own artwork lives: stable at the root, other channels in their folder. */
export function appIconBase(icon: AppIcon) {
  return icon === 'stable' ? '' : `/${icon}`;
}

/**
 * The icons a build can wear: its own channel's and those of the channels it comes before.
 * Stable has only its own, preview adds Stable, and dev can show any of the three. The
 * Android app refuses the same choices (AppIcons.java), and index.html restores them.
 */
export function appIconChoices(channel: AppIcon): AppIcon[] {
  return APP_ICONS.slice(0, APP_ICONS.indexOf(channel) + 1);
}
