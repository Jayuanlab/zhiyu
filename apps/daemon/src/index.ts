import { createDaemonServer } from './server';

const host = process.env.ZHIYU_DAEMON_HOST || '127.0.0.1';
const port = Number(process.env.ZHIYU_DAEMON_PORT || '4315');

const daemon = createDaemonServer({ host, port });

async function main() {
  const bound = await daemon.start();
  const health = daemon.service.getHealthStatus();
  console.log(
    `[zhiyu-daemon] listening on http://${bound.host}:${bound.port}`,
  );
  console.log(`[zhiyu-daemon] dataDir=${health.dataDir}`);
  console.log(`[zhiyu-daemon] workspaceDir=${health.workspaceDir}`);
  console.log(
    `[zhiyu-daemon] modelConfigured=${health.modelConfigured}${
      health.activeModel ? ` (${health.activeModel.modelId})` : ''
    }`,
  );
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`[zhiyu-daemon] received ${signal}, shutting down...`);
  await daemon.stop();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((error) => {
  console.error('[zhiyu-daemon] failed to start:', error);
  process.exit(1);
});
