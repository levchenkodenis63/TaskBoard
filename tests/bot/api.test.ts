import { expect, it, vi } from 'vitest';
import { TelegramApi, TELEGRAM_API_ORIGIN } from '../../src/worker/bot/api';
import type { FetchLike } from '../../src/worker/auth/oidc';

it('uses staging-compatible fetch and rejects a Telegram redirect without another request', async () => {
  const fetch = vi.fn<FetchLike>()
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(new Response(null, {
      status: 307,
      headers: { Location: 'https://example.invalid/redirect' },
    }));
  const api = new TelegramApi({ fetch, token: '123:synthetic' });

  await expect(api.sendMessage(123, 'Тест')).resolves.toBe(true);
  await expect(api.answerCallbackQuery('synthetic-id')).resolves.toBe(false);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    `${TELEGRAM_API_ORIGIN}/bot123:synthetic/sendMessage`,
    expect.objectContaining({ redirect: 'manual' }),
  );
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    `${TELEGRAM_API_ORIGIN}/bot123:synthetic/answerCallbackQuery`,
    expect.objectContaining({ redirect: 'manual' }),
  );
});
