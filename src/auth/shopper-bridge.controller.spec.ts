import { cookieOptions } from './shopper-bridge.controller.js';

describe('cookieOptions', () => {
  const origEnv = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = origEnv;
  });

  it('dev on a *.localhost host: SameSite=None AND Secure (browsers reject None without Secure)', () => {
    process.env.NODE_ENV = 'development';
    const o = cookieOptions('saigon-taste.localhost');
    expect(o.sameSite).toBe('none');
    expect(o.secure).toBe(true); // the bug: was false, so the cookie was rejected
    expect(o.httpOnly).toBe(true);
    expect(o.domain).toBeUndefined(); // host-only in dev
  });

  it('prod platform subdomain: Lax + Secure + shared .runyourtable.com', () => {
    process.env.NODE_ENV = 'production';
    const o = cookieOptions('saigon-taste.runyourtable.com');
    expect(o).toMatchObject({ sameSite: 'lax', secure: true, domain: '.runyourtable.com' });
  });

  it('prod custom domain: Lax + Secure + host-only', () => {
    process.env.NODE_ENV = 'production';
    const o = cookieOptions('theirrestaurant.com');
    expect(o.sameSite).toBe('lax');
    expect(o.secure).toBe(true);
    expect(o.domain).toBeUndefined();
  });
});
