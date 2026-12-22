import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  newWebhookSecret,
  secretKey,
  signWebhookBody,
} from './signing';

/** The stored value with one bit flipped in its sealed byte `at`, wrapping around (-1 is the tag's last). */
function tamper(stored: string, at: number) {
  const [version, iv, sealed] = stored.split('.');
  const bytes = Buffer.from(sealed ?? '', 'base64url');
  const index = ((at % bytes.length) + bytes.length) % bytes.length;
  bytes[index] = (bytes[index] ?? 0) ^ 1;
  return `${version}.${iv}.${bytes.toString('base64url')}`;
}

describe('webhook secrets', () => {
  it('have the Throw prefix and 32 random bytes', () => {
    const secret = newWebhookSecret();
    expect(secret).toMatch(/^throw_whsec_[A-Za-z0-9_-]{43}$/);
    expect(newWebhookSecret()).not.toBe(secret);
  });

  it('round-trip through encryption and fail closed under another server secret', () => {
    const key = secretKey('server-secret-server-secret-server-secret');
    const secret = newWebhookSecret();
    const stored = encryptSecret(secret, key);
    expect(stored).toMatch(/^v1\./);
    expect(stored).not.toContain(secret);
    expect(encryptSecret(secret, key)).not.toBe(stored);
    expect(decryptSecret(stored, key)).toBe(secret);
    expect(decryptSecret(stored, secretKey('another-server-secret-another-secret'))).toBeNull();
    expect(decryptSecret(tamper(stored, 0), key)).toBeNull();
    expect(decryptSecret(tamper(stored, -1), key)).toBeNull();
    expect(decryptSecret('plain', key)).toBeNull();
  });

  it('reject a flipped bit in the ciphertext or tag every time', () => {
    const key = secretKey('server-secret-server-secret-server-secret');
    // Editing the base64url text instead could leave the bytes unchanged: the last character of
    // 71 sealed bytes carries padding bits the decoder ignores.
    for (let run = 0; run < 1000; run++) {
      const secret = newWebhookSecret();
      const stored = encryptSecret(secret, key);
      expect(decryptSecret(stored, key)).toBe(secret);
      expect(decryptSecret(tamper(stored, run), key)).toBeNull();
    }
  });
});

describe('signWebhookBody', () => {
  it('is the lowercase hex HMAC-SHA256 of the exact bytes', () => {
    const body = '{"event":"webhook.test","note":"ünïcode"}';
    const signature = signWebhookBody('throw_whsec_key', body);
    expect(signature).toBe(
      `sha256=${createHmac('sha256', 'throw_whsec_key').update(Buffer.from(body, 'utf8')).digest('hex')}`,
    );
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(signWebhookBody('throw_whsec_key', `${body} `)).not.toBe(signature);
  });
});
