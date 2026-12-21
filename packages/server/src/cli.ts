import { StructuredLogger } from '@yidot/core';
import { createAppContext } from './app-context.js';
import { loadServerConfig } from './config-loader.js';

const logger = new StructuredLogger({ level: 'info', base: { service: 'yidot-server' } });

async function main(): Promise<void> {
  const loaded = loadServerConfig();
  const app = createAppContext(loaded.serverConfig);
  const started = await app.start({ host: loaded.host, port: loaded.port });
  app.scheduler.start(5_000);

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server.stopping', { signal });
    void app.shutdown().then(
      (phases) => {
        logger.info('server.stopped', { phases: [...phases] });
        process.exit(0);
      },
      (err: unknown) => {
        logger.error('server.stop_failed', {
          error: err instanceof Error ? err.message : 'shutdown_error',
        });
        process.exit(1);
      },
    );
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  logger.info('server.started', {
    event: 'server.started',
    host: loaded.host,
    port: started.port,
    dataDir: loaded.dataDir,
    defaultEngineKind: loaded.serverConfig.defaultEngineKind,
  });
}

void main().catch((err: unknown) => {
  logger.error('server.fatal', {
    error: err instanceof Error ? err.message : 'startup_error',
  });
  process.exit(1);
});
