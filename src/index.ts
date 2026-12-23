import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWhatsAppClient, shutdownWhatsAppClient } from './whatsapp.js';
import { processAndEchoMedia } from './mediaHandler.js';
import { cleanupTempDir } from './fileManager.js';

/**
 * Loads .env from current working directory or project root if present (Node.js 20.12+ built-in).
 */
function loadEnvironmentFile(): void {
  const cwdEnv = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(cwdEnv)) {
    process.loadEnvFile(cwdEnv);
    return;
  }

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const rootEnv = path.resolve(moduleDir, '..', '.env');
  if (fs.existsSync(rootEnv)) {
    process.loadEnvFile(rootEnv);
  }
}

loadEnvironmentFile();

let shutdownInProgress = false;

async function handleShutdown(signal: string): Promise<void> {
  if (shutdownInProgress) {
    return;
  }
  shutdownInProgress = true;

  console.log(`\n[INFO] Received ${signal}. Shutting down gracefully...`);
  try {
    await shutdownWhatsAppClient();
    await cleanupTempDir();
  } catch (error) {
    console.error('[ERROR] Error during graceful shutdown:', error);
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => {
  void handleShutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void handleShutdown('SIGTERM');
});

async function main(): Promise<void> {
  try {
    await cleanupTempDir();

    await createWhatsAppClient({
      onMediaDetected: async (sock, msg, senderJid, media) => {
        await processAndEchoMedia(sock, msg, senderJid, media);
      }
    });
  } catch (error) {
    console.error('[ERROR] Failed to start WhatsApp client:', error);
    process.exit(1);
  }
}

main();
