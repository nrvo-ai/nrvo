// appJwt inside workerd, with a GitHub-style PKCS#1 private key.

import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appJwt } from '../src/github.ts';

describe('appJwt', () => {
  it('signs RS256 with iat backdated 60s and a 9-minute life', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    expect(pem).toMatch(/BEGIN RSA PRIVATE KEY/);
    const jwt = appJwt('123', pem, 1_700_000_000_000);
    const [head, body, sig] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toEqual({
      iss: '123',
      iat: 1_699_999_940,
      exp: 1_700_000_480,
    });
    const ok = createVerify('RSA-SHA256')
      .update(`${head}.${body}`)
      .verify(publicKey, Buffer.from(sig, 'base64url'));
    expect(ok).toBe(true);
  });
});
