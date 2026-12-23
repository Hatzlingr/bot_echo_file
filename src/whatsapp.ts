import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  WASocket,
  WAVersion
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { handleIncomingMessages, MediaCallback } from './messageHandler.js';

export interface WhatsAppClientOptions {
  authDir?: string;
  pairingNumber?: string;
  onSocketReady?: (sock: WASocket) => void;
  onMediaDetected?: MediaCallback;
}

const INITIAL_RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 60000;

let activeSocket: WASocket | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAttempts = 0;
let isShuttingDown = false;
let pairingCodeRequested = false;
let cachedVersion: WAVersion | null = null;

/**
 * Computes exponential backoff delay in milliseconds, capped at MAX_RECONNECT_DELAY_MS.
 */
export function calculateReconnectDelay(attempt: number): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(INITIAL_RECONNECT_DELAY_MS * Math.pow(2, safeAttempt), MAX_RECONNECT_DELAY_MS);
}

/**
 * Detaches event listeners from a previous socket instance to avoid listener leaks.
 */
function detachSocketListeners(sock: WASocket | null): void {
  if (!sock) return;
  sock.ev.removeAllListeners('creds.update');
  sock.ev.removeAllListeners('messages.upsert');
  sock.ev.removeAllListeners('connection.update');
}

/**
 * Schedules a reconnection attempt with exponential backoff.
 * If an attempt throws, schedules another retry automatically.
 */
function scheduleReconnect(options: WhatsAppClientOptions): void {
  if (isShuttingDown || reconnectTimer) {
    return;
  }

  const delayMs = calculateReconnectDelay(reconnectAttempts);
  reconnectAttempts += 1;

  console.log(`[INFO] Reconnecting in ${(delayMs / 1000).toFixed(0)}s (attempt ${reconnectAttempts})...`);

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (isShuttingDown) {
      return;
    }

    try {
      await createWhatsAppClient(options);
    } catch (err) {
      console.error('[ERROR] Reconnection attempt failed:', err);
      scheduleReconnect(options);
    }
  }, delayMs);
}

/**
 * Resolves the latest WhatsApp Web version with fallback to cached/default version on network errors.
 */
async function resolveWaVersion(): Promise<WAVersion | undefined> {
  try {
    const { version } = await fetchLatestBaileysVersion();
    cachedVersion = version;
    console.log(`[INFO] Using WhatsApp Web version: ${version.join('.')}`);
    return version;
  } catch (error) {
    if (cachedVersion) {
      console.warn(
        `[WARN] Failed to fetch latest WA version, reusing cached ${cachedVersion.join('.')}:`,
        error
      );
      return cachedVersion;
    }
    console.warn('[WARN] Failed to fetch latest WA version, using Baileys default:', error);
    return undefined;
  }
}

/**
 * Initializes and connects to WhatsApp using Baileys.
 */
export async function createWhatsAppClient(options: WhatsAppClientOptions = {}): Promise<WASocket> {
  isShuttingDown = false;
  const authDir = options.authDir || process.env.AUTH_DIR || './auth';
  const pairingNumber = options.pairingNumber || process.env.PAIRING_NUMBER;
  const cleanedPairingNumber = pairingNumber ? pairingNumber.replace(/[^0-9]/g, '') : '';

  // Ensure auth directory exists
  if (!fs.existsSync(authDir)) {
    fs.mkdirSync(authDir, { recursive: true });
  }

  // Detach listeners from any previous socket instance
  detachSocketListeners(activeSocket);

  console.log('[INFO] Starting WhatsApp bot');
  console.log('[INFO] Loading authentication credentials...');

  const { state, saveCreds } = await useMultiFileAuthState(path.resolve(authDir));
  const version = await resolveWaVersion();

  console.log('[INFO] Connecting');

  // Internal Baileys logger silenced by default to keep terminal readable
  const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger,
    defaultQueryTimeoutMs: 60000
  });

  activeSocket = sock;
  pairingCodeRequested = false;

  // Persist authentication state changes
  sock.ev.on('creds.update', saveCreds);

  // Listen for incoming messages and handle media detection
  sock.ev.on('messages.upsert', async (upsert) => {
    await handleIncomingMessages(sock, upsert, options.onMediaDetected);
  });

  // Handle connection status, auth flows (QR / Pairing Code), and reconnection
  sock.ev.on('connection.update', async (update) => {
    // Ignore stale events from replaced sockets
    if (sock !== activeSocket) {
      return;
    }

    const { connection, lastDisconnect, qr } = update;

    // Request pairing code once the handshake finishes and WA requests auth (qr emitted)
    if (
      !state.creds.registered &&
      cleanedPairingNumber &&
      !pairingCodeRequested &&
      qr
    ) {
      pairingCodeRequested = true;
      try {
        console.log(`[INFO] Requesting pairing code for ${cleanedPairingNumber}...`);
        const code = await sock.requestPairingCode(cleanedPairingNumber);
        console.log(`[INFO] WhatsApp Pairing Code: ${code}`);
        console.log('[INFO] Enter this code in WhatsApp -> Linked Devices -> Link with phone number');
      } catch (error) {
        pairingCodeRequested = false;
        console.error('[ERROR] Failed to obtain pairing code:', error);
      }
    }

    // Display QR Code if pairing number was not provided
    if (qr && !cleanedPairingNumber) {
      console.log('\n[INFO] Scan the QR code below using WhatsApp (Linked Devices / Perangkat Tertaut):');
      qrcode.generate(qr, { small: true });
      console.log('[INFO] Waiting for QR code scan...\n');
    }

    if (connection === 'close') {
      detachSocketListeners(sock);

      if (isShuttingDown) {
        console.log('[INFO] WhatsApp connection closed cleanly');
        return;
      }

      const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      console.log(`[WARN] Connection closed (code: ${statusCode ?? 'unknown'})`);

      if (shouldReconnect) {
        scheduleReconnect(options);
      } else {
        console.log('[ERROR] Logged out from WhatsApp. Clear the auth directory to link a new session.');
      }
    } else if (connection === 'open') {
      reconnectAttempts = 0;
      pairingCodeRequested = false;

      console.log('[INFO] Authentication successful');
      console.log('[INFO] Bot ready');

      if (options.onSocketReady) {
        options.onSocketReady(sock);
      }
    }
  });

  return sock;
}

/**
 * Gracefully stops any pending reconnect timers and closes the active WhatsApp socket.
 */
export async function shutdownWhatsAppClient(): Promise<void> {
  isShuttingDown = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const sock = activeSocket;
  activeSocket = null;

  if (sock) {
    detachSocketListeners(sock);
    try {
      await sock.end(undefined);
    } catch (error) {
      console.warn('[WARN] Error while closing WhatsApp socket:', error);
    }
  }
}

/**
 * Returns currently active socket instance if available.
 */
export function getActiveSocket(): WASocket | null {
  return activeSocket;
}
