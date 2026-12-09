import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  createStandApp,
  loadStandConfigFromEnv,
  type StandConfig,
  type StandOptions,
} from './stand.ts';

export function createStandServer(
  config: StandConfig,
  options: StandOptions = {},
): Server {
  return createServer(createStandApp(config, options).handler);
}

function readPort(raw: string | undefined): number {
  if (raw === undefined) {
    return 8788;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535');
  }
  return port;
}

async function main(): Promise<void> {
  const config = loadStandConfigFromEnv();
  const host = process.env['HOST'] ?? '127.0.0.1';
  const port = readPort(process.env['PORT']);
  const server = createStandServer(config);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  console.log(`[tsk-003] stand listening on http://${host}:${port}`);
  console.log(
    '[tsk-003] routes: /health, /auth/start, /auth/callback, /auth/result, /miniapp, /telegram/webhook, /me, /api/identity/compare',
  );
  console.log('[tsk-003] AC-02 is NOT RUN until a real test bot and devices are used');
}

const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(entryPoint).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'startup failed';
    console.error(`[tsk-003] ${message}`);
    process.exitCode = 1;
  });
}
