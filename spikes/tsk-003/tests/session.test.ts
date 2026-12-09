import { describe, expect, it } from 'vitest';
import {
  SESSION_COOKIE_NAME,
  SessionStore,
  readSessionToken,
  serializeSessionCookie,
} from '../src/session';

const NOW = 1_800_000_000;
const USER_ID = '424242';

function cookiePair(setCookie: string): string {
  const pair = setCookie.split(';')[0];
  if (!pair) {
    throw new Error('expected Set-Cookie value');
  }
  return pair;
}

describe('Сессия и cookie', () => {
  it('выставляет __Host-cookie с Secure, HttpOnly, SameSite=Lax и Path=/', () => {
    const store = new SessionStore();
    const issued = store.issue(USER_ID, NOW);
    expect(issued.setCookie).toContain(`${SESSION_COOKIE_NAME}=${issued.token}`);
    expect(issued.setCookie).toContain('Path=/');
    expect(issued.setCookie).toContain('HttpOnly');
    expect(issued.setCookie).toContain('Secure');
    expect(issued.setCookie).toContain('SameSite=Lax');
    expect(issued.setCookie).not.toContain('Domain=');
  });

  it('отклоняет токен неверного формата при сериализации cookie', () => {
    expect(() => serializeSessionCookie('too-short')).toThrow('invalid session token format');
  });

  it('получает сессию из cookie на следующем запросе и после перезагрузки', () => {
    const store = new SessionStore();
    const issued = store.issue(USER_ID, NOW);
    const cookieHeader = `other=value; ${cookiePair(issued.setCookie)}`;

    expect(store.authenticate(cookieHeader, NOW + 1)).toMatchObject({
      userId: USER_ID,
    });
    expect(store.authenticate(cookieHeader, NOW + 2)).toMatchObject({
      userId: USER_ID,
    });
  });

  it('создаёт отдельные сессии устройств', () => {
    const store = new SessionStore();
    const desktop = store.issue(USER_ID, NOW);
    const mobile = store.issue(USER_ID, NOW + 1);

    expect(desktop.token).not.toBe(mobile.token);
    expect(
      store.authenticate(cookiePair(desktop.setCookie), NOW + 2)?.userId,
    ).toBe(USER_ID);
    expect(
      store.authenticate(cookiePair(mobile.setCookie), NOW + 2)?.userId,
    ).toBe(USER_ID);
  });

  it('отклоняет истёкшую сессию', () => {
    const store = new SessionStore();
    const issued = store.issue(USER_ID, NOW, 60);
    expect(store.authenticate(cookiePair(issued.setCookie), NOW + 60)).toBeUndefined();
  });

  it('отзывает текущую сессию', () => {
    const store = new SessionStore();
    const issued = store.issue(USER_ID, NOW);
    store.revoke(cookiePair(issued.setCookie), NOW + 1);
    expect(store.authenticate(cookiePair(issued.setCookie), NOW + 2)).toBeUndefined();
  });

  it('не принимает cookie с другим именем', () => {
    const store = new SessionStore();
    const issued = store.issue(USER_ID, NOW);
    expect(store.authenticate(`taskboard=${issued.token}`, NOW + 1)).toBeUndefined();
  });

  it('извлекает значение cookie без раскрытия остальных cookie', () => {
    expect(readSessionToken('a=1; __Host-taskboard=synthetic-token; b=2')).toBe(
      'synthetic-token',
    );
  });
});
