import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  assertHostConfig,
  type HostConfig,
  hostConfigProblem,
  hostCookie,
  sessionCookie,
  sessionTokenFromCookieHeader,
} from '../src/index.ts';
import { TEST_CONFIG } from './worker.ts';

const config = (cookiePrefix: string): HostConfig => ({ ...TEST_CONFIG, cookiePrefix });

describe('cookie names', () => {
  it('the Google sign-in start sets the prefixed state, verifier and return cookies', async () => {
    const res = await SELF.fetch('http://localhost/auth/google/start?return=/x', {
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
    await res.text();
    expect(res.headers.get('location')).toMatch(/^https:\/\/accounts\.google\.com\//);
    const names = res.headers.getSetCookie().map((c) => c.split('=')[0]!);
    expect(names.sort()).toEqual(['tst_oauth_state', 'tst_oauth_verifier', 'tst_return']);
  });

  it('keeps the AutoLogger names byte-identical (al_)', () => {
    const al = config('al_');
    expect(sessionCookie(al)).toBe('al_session');
    expect(hostCookie(al, 'oauth_verifier')).toBe('al_oauth_verifier');
    expect(sessionTokenFromCookieHeader(al, 'study_session=s; al_session=a%3Db')).toBe('a=b');
  });

  it('gives Study its own names (study_), so neither reads the other session', () => {
    const study = config('study_');
    expect(hostCookie(study, 'return')).toBe('study_return');
    expect(sessionTokenFromCookieHeader(study, 'al_session=a')).toBeUndefined();
    expect(sessionTokenFromCookieHeader(study, 'al_session=a; study_session=s')).toBe('s');
    expect(sessionTokenFromCookieHeader(study, undefined)).toBeUndefined();
  });
});

describe('DEV_LOGIN', () => {
  it('refuses to start unless the public URL is this machine', () => {
    for (const publicUrl of [
      'http://localhost:5173',
      'http://127.0.0.1:8080',
      'http://localhost',
      // open-compute's origin for a Worker: always loopback (RFC 6761).
      'http://factory.acc123.localhost:8787',
    ])
      expect(hostConfigProblem({ devLogin: true, publicUrl })).toBeNull();
    for (const publicUrl of [
      'https://autologger.example.com',
      'http://192.168.1.5:5173',
      'http://localhost.evil.test',
      'http://evil-localhost',
      'not a url',
    ])
      expect(hostConfigProblem({ devLogin: true, publicUrl })).toMatch(/DEV_LOGIN/);
    expect(hostConfigProblem({ devLogin: false, publicUrl: 'https://x.example' })).toBeNull();
    expect(() =>
      assertHostConfig({ ...TEST_CONFIG, publicUrl: 'https://study.example.com' }),
    ).toThrow(/DEV_LOGIN/);
  });
});
