import { describe, expect, it } from 'vitest';
import { createHarness } from './support/harness';
import { createFailingDatabase } from './support/d1';

/**
 * Ограничение частоты попыток входа до записи state в D1
 * (ARCHITECTURE.md §3, замечание 4 ревью TSK-004).
 */

const CLIENT_IP = '203.0.113.7';

async function startRequest(
  harness: ReturnType<typeof createHarness>,
  ip?: string,
): Promise<Response> {
  return harness.request('/auth/telegram/start', {
    headers: ip ? { 'cf-connecting-ip': ip } : {},
  });
}

describe('ограничение частоты /auth/telegram/start', () => {
  it('после 10 попыток в минуту отвечает 429 и не пишет state', async () => {
    const harness = createHarness();
    try {
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const response = await startRequest(harness, CLIENT_IP);
        expect(response.status).toBe(302);
      }
      expect(harness.count('auth_flows')).toBe(10);

      const limited = await startRequest(harness, CLIENT_IP);
      expect(limited.status).toBe(429);
      expect(limited.headers.get('cache-control')).toBe('no-store');
      expect(limited.headers.get('retry-after')).toBe('60');
      const body = (await limited.json()) as { error: { code: string } };
      expect(body.error.code).toBe('RATE_LIMITED');

      // Отклонённый запрос не создал state в D1.
      expect(harness.count('auth_flows')).toBe(10);
    } finally {
      harness.close();
    }
  });

  it('другой клиент не ограничивается лимитом первого', async () => {
    const harness = createHarness();
    try {
      for (let attempt = 1; attempt <= 11; attempt += 1) {
        await startRequest(harness, CLIENT_IP);
      }
      const limited = await startRequest(harness, CLIENT_IP);
      expect(limited.status).toBe(429);

      const other = await startRequest(harness, '198.51.100.9');
      expect(other.status).toBe(302);
    } finally {
      harness.close();
    }
  });

  it('в новом окне лимит сбрасывается', async () => {
    const harness = createHarness();
    try {
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        await startRequest(harness, CLIENT_IP);
      }
      expect((await startRequest(harness, CLIENT_IP)).status).toBe(429);

      harness.now += 60;
      expect((await startRequest(harness, CLIENT_IP)).status).toBe(302);
    } finally {
      harness.close();
    }
  });

  it('без CF-Connecting-IP лимит не применяется (локальная разработка)', async () => {
    const harness = createHarness();
    try {
      for (let attempt = 1; attempt <= 12; attempt += 1) {
        const response = await startRequest(harness);
        expect(response.status).toBe(302);
      }
      expect(harness.count('auth_flows')).toBe(12);
    } finally {
      harness.close();
    }
  });

  it('в D1 хранится только хэш ключа, без IP', async () => {
    const harness = createHarness();
    try {
      await startRequest(harness, CLIENT_IP);
      const rows = harness.sql<{ key_hash: string; count: number }>(
        'SELECT key_hash, count FROM auth_rate_limits',
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(rows)).not.toContain(CLIENT_IP);
    } finally {
      harness.close();
    }
  });

  it('ошибка уборки старых окон не блокирует вход', async () => {
    const harness = createHarness();
    try {
      const failingDb = createFailingDatabase(harness.env.DB, 'DELETE FROM auth_rate_limits');
      const response = await harness.app.request(
        `${harness.origin}/auth/telegram/start`,
        { headers: { 'cf-connecting-ip': CLIENT_IP } },
        { ...harness.env, DB: failingDb },
      );

      expect(response.status).toBe(302);
      expect(harness.count('auth_flows')).toBe(1);
      // Счётчик попытки всё равно зафиксирован.
      expect(
        harness.sql<{ count: number }>('SELECT count FROM auth_rate_limits')[0]?.count,
      ).toBe(1);
    } finally {
      harness.close();
    }
  });
});
