import { releaseChannelSchema } from '@throw/shared';
import { z } from 'zod';
import { isProxyRange } from './lib/clientIp';
import { isAllowedHostPattern } from './webhooks/policy';

const list = (value: string) =>
  value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.url(),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  ELECTRIC_URL: z.url(),
  ELECTRIC_SECRET: z.string().optional(),
  /** Extra origins allowed to call the API, e.g. the Vite dev server. Comma separated. */
  TRUSTED_ORIGINS: z.string().default('').transform(list),
  /**
   * Whether anyone who reaches the server may make an account. The first account, the
   * admin's, can always be made; when `closed`, every one after it needs an admin's invite.
   * `invite` is an older name for `closed`, which deployed Compose files still pass.
   */
  REGISTRATION: z
    .enum(['open', 'closed', 'invite'])
    .default('closed')
    .transform((mode) => (mode === 'invite' ? 'closed' : mode)),
  /**
   * Addresses or CIDR ranges of the reverse proxies in front of the server. Only a
   * connection from one of them has its X-Forwarded-For believed. Comma separated.
   */
  TRUSTED_PROXIES: z
    .string()
    .default('')
    .transform(list)
    .refine((entries) => entries.every(isProxyRange), 'Use IP addresses or CIDR ranges'),
  /** Better Auth rate limiting (on in production). Disable only for automated tests. */
  AUTH_RATE_LIMIT: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /** Directory containing the built web app. Served when set. */
  WEB_DIST_DIR: z.string().optional(),
  /** The release this image was built from. Unset in development. */
  THROW_VERSION: z.string().optional(),
  BACKUPS_DIR: z.string().default('/data/backups'),
  UPDATE_BACKUPS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  UPDATE_BACKUPS_KEPT: z.coerce.number().int().min(1).default(10),
  /** Where attachments are kept. In a container this must be on a mounted volume (ADR 0025). */
  ATTACHMENTS_DIR: z.string().default('/data/attachments'),
  /** The largest file, in MiB. Sizes are Postgres integers, so under 2 GiB. */
  ATTACHMENT_MAX_MB: z.coerce.number().int().min(1).max(2047).default(100),
  /** What one workspace's attachments may add up to, in MiB. 0 for no limit. */
  ATTACHMENT_QUOTA_MB: z.coerce.number().int().min(0).default(10_240),
  /** The media types people may attach: exact, `type/*`, or everything. Comma separated. */
  ATTACHMENT_TYPES: z
    .string()
    .default('*/*')
    .transform((value) => list(value.toLowerCase()))
    .refine(
      (entries) =>
        entries.length > 0 &&
        entries.every((entry) => /^(\*\/\*|[\w.+-]+\/(\*|[\w.+-]+))$/.test(entry)),
      'Use media types such as image/* or application/pdf',
    ),
  /** Whether manual and scheduled backups hold the attachments' files. */
  BACKUP_ATTACHMENTS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  THROW_CHANNEL: releaseChannelSchema.default('dev'),
  /**
   * Webhook hosts the operator trusts on a private network, such as a tailnet: exact names
   * or `*.` suffixes (`*.example-tailnet.ts.net`). Comma separated. See ADR 0015.
   */
  WEBHOOK_ALLOWED_HOSTS: z
    .string()
    .default('')
    .transform(list)
    .refine(
      (entries) => entries.every(isAllowedHostPattern),
      'Use host names or *.suffix patterns',
    ),
  /** Address ranges webhooks may reach even when they are private, such as 100.64.0.0/10. */
  WEBHOOK_ALLOWED_CIDRS: z
    .string()
    .default('')
    .transform(list)
    .refine((entries) => entries.every(isProxyRange), 'Use IP addresses or CIDR ranges'),
  /**
   * Whether the server fetches the pages linked from tasks for their previews (ADR 0020).
   * Off, links show as their address.
   */
  LINK_PREVIEWS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /** Lets link previews fetch from this machine's loopback. For automated tests only. */
  LINK_PREVIEW_ALLOW_LOOPBACK: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /** Lets webhooks reach plain-HTTP loopback receivers. For automated tests only. */
  WEBHOOK_ALLOW_LOOPBACK_HTTP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

export const env = envSchema
  .refine(
    (parsed) => !(parsed.NODE_ENV === 'production' && parsed.WEBHOOK_ALLOW_LOOPBACK_HTTP),
    'WEBHOOK_ALLOW_LOOPBACK_HTTP is for tests and cannot be set in production',
  )
  .refine(
    (parsed) => !(parsed.NODE_ENV === 'production' && parsed.LINK_PREVIEW_ALLOW_LOOPBACK),
    'LINK_PREVIEW_ALLOW_LOOPBACK is for tests and cannot be set in production',
  )
  .parse(process.env);

/** Origins used by the Capacitor Android WebView. */
export const NATIVE_APP_ORIGINS = ['https://localhost', 'capacitor://localhost'];
