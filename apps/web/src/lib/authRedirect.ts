import { z } from 'zod';

export const authRedirectSearchSchema = z.object({
  // A return destination must stay on this origin, including after browser URL normalization.
  redirect: z
    .string()
    .regex(/^\/(?!\/)[^\s\\]*$/)
    .optional()
    .catch(undefined),
});

/** Whether a destination is a request to this browser rather than a page of one account's data. */
export function opensForAnyAccount(destination: string | undefined): boolean {
  return /^\/oauth\/consent(?:[?#]|$)/.test(destination ?? '');
}

/** Carries a destination's fragment through full auth/setup reloads without logging it. */
export function authReturnTo(destination: string | undefined, fragment: string): string {
  const path = destination ?? '/';
  return destination && !path.includes('#') && fragment.startsWith('#') ? path + fragment : path;
}
