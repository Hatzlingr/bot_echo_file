import { proto, WASocket, WAMessage, WAMessageKey } from '@whiskeysockets/baileys';
import {
  formatUptime,
  getBotStats,
  isBotPaused,
  setBotPaused
} from './botState.js';
import { getMaxFileSizeBytes } from './mediaHandler.js';
import { getRateLimitConfig } from './rateLimiter.js';

export type AdminCommand = '!status' | '!pause' | '!resume';

/**
 * Parses a comma-separated list of admin phone numbers into normalized digits.
 */
export function parseAdminNumbers(raw?: string): Set<string> {
  const value = raw ?? process.env.ADMIN_NUMBERS ?? '';
  const numbers = value
    .split(',')
    .map((entry) => entry.replace(/[^0-9]/g, ''))
    .filter(Boolean);
  return new Set(numbers);
}

/**
 * Normalizes a JID by stripping device suffix (e.g. "628123:12@s.whatsapp.net" -> "628123@s.whatsapp.net").
 */
function normalizeBaseJid(jid?: string | null): string | null {
  if (!jid) return null;
  const [userWithDevice, server] = jid.split('@');
  if (!userWithDevice || !server) return null;
  const user = userWithDevice.split(':')[0];
  return user ? `${user}@${server}` : null;
}

/**
 * Extracts normalized phone digits from a phone-based JID.
 */
function extractPhoneDigits(jid?: string | null): string | null {
  const normalized = normalizeBaseJid(jid);
  if (!normalized || (!normalized.endsWith('@s.whatsapp.net') && !normalized.endsWith('@c.us'))) {
    return null;
  }
  const digits = normalized.split('@')[0].replace(/[^0-9]/g, '');
  return digits || null;
}

/**
 * Extracts plain text from an unwrapped WhatsApp message.
 */
export function extractTextContent(msg?: proto.IMessage | null): string | null {
  if (!msg) return null;
  if (typeof msg.conversation === 'string' && msg.conversation.trim()) {
    return msg.conversation.trim();
  }
  if (typeof msg.extendedTextMessage?.text === 'string' && msg.extendedTextMessage.text.trim()) {
    return msg.extendedTextMessage.text.trim();
  }
  return null;
}

/**
 * Parses an exact admin command (!status, !pause, !resume), or returns null.
 */
export function parseAdminCommand(text?: string | null): AdminCommand | null {
  if (!text) return null;
  const normalized = text.trim().toLowerCase();
  if (normalized === '!status' || normalized === '!pause' || normalized === '!resume') {
    return normalized;
  }
  return null;
}

/**
 * Checks whether a message sender is authorized to execute admin commands.
 * - Messages sent by the bot's own phone in self-chat are always authorized.
 * - Incoming messages from other chats require the sender's number to be in ADMIN_NUMBERS.
 */
export function isAuthorizedAdmin(
  msg: proto.IWebMessageInfo,
  sockUser?: { id?: string; lid?: string },
  adminNumbers: Set<string> = parseAdminNumbers()
): boolean {
  const key = msg.key as WAMessageKey | undefined;
  if (!key?.remoteJid) {
    return false;
  }

  // Self-chat control: owner messaging themselves from the bot's WhatsApp account
  if (key.fromMe) {
    const remoteBase = normalizeBaseJid(key.remoteJid);
    const remoteAltBase = normalizeBaseJid(key.remoteJidAlt);
    const ownIds = new Set(
      [normalizeBaseJid(sockUser?.id), normalizeBaseJid(sockUser?.lid)].filter(
        (id): id is string => id !== null
      )
    );

    if (ownIds.size === 0) {
      return false;
    }

    return (
      (remoteBase !== null && ownIds.has(remoteBase)) ||
      (remoteAltBase !== null && ownIds.has(remoteAltBase))
    );
  }

  if (adminNumbers.size === 0) {
    return false;
  }

  const isGroup = key.remoteJid.endsWith('@g.us');
  const candidates = isGroup
    ? [key.participant, key.participantAlt]
    : [key.remoteJid, key.remoteJidAlt];

  return candidates.some((candidate) => {
    const phone = extractPhoneDigits(candidate);
    return phone !== null && adminNumbers.has(phone);
  });
}

/**
 * Builds the formatted status message for `!status`.
 */
export function buildStatusMessage(): string {
  const stats = getBotStats();
  const memoryMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
  const maxSizeBytes = getMaxFileSizeBytes();
  const maxSizeLabel = Number.isFinite(maxSizeBytes)
    ? `${(maxSizeBytes / (1024 * 1024)).toFixed(0)} MB`
    : 'Unlimited';

  const rateConfig = getRateLimitConfig();
  const rateLimitLabel =
    rateConfig.maxRequests > 0
      ? `${rateConfig.maxRequests} req / ${Math.round(rateConfig.windowMs / 1000)}s`
      : 'Off';

  const allowGroups = process.env.ALLOW_GROUPS?.toLowerCase() === 'true';

  return [
    '🤖 *WhatsApp File Echo Bot — Status*',
    `• State: ${stats.paused ? '⏸️ Dijeda (Paused)' : '🟢 Aktif'}`,
    `• Uptime: ${formatUptime(stats.uptimeMs)}`,
    `• RAM (RSS): ${memoryMb} MB`,
    `• Media: ${stats.processedCount} sukses | ${stats.failedCount} gagal | ${stats.rateLimitedCount} rate-limited`,
    `• Batas Ukuran: ${maxSizeLabel}`,
    `• Rate Limit: ${rateLimitLabel}`,
    `• Grup: ${allowGroups ? 'Diizinkan' : 'Diblokir'}`
  ].join('\n');
}

/**
 * Handles `!status`, `!pause`, and `!resume` commands if the message is an authorized command.
 * Returns true if the message was handled as a command, false otherwise.
 */
export async function handleAdminCommand(
  sock: WASocket,
  msg: proto.IWebMessageInfo,
  unwrappedMessage: proto.IMessage | null,
  adminNumbers?: Set<string>
): Promise<boolean> {
  const text = extractTextContent(unwrappedMessage);
  const command = parseAdminCommand(text);
  if (!command) {
    return false;
  }

  const targetJid = msg.key?.remoteJid;
  if (!targetJid) {
    return false;
  }

  if (!isAuthorizedAdmin(msg, sock.user, adminNumbers)) {
    console.warn(`[WARN] Unauthorized admin command "${command}" ignored from ${targetJid}`);
    return true;
  }

  let replyText: string;

  switch (command) {
    case '!status':
      replyText = buildStatusMessage();
      break;

    case '!pause':
      if (isBotPaused()) {
        replyText = '⏸️ Bot memang sedang dalam keadaan dijeda. Kirim `!resume` untuk mengaktifkan kembali.';
      } else {
        setBotPaused(true);
        console.log(`[INFO] Bot paused by admin command from ${targetJid}`);
        replyText = '⏸️ Bot dijeda. Auto-echo media dinonaktifkan sementara.\nKirim `!resume` untuk mengaktifkan kembali.';
      }
      break;

    case '!resume':
      if (!isBotPaused()) {
        replyText = '▶️ Bot memang sudah dalam keadaan aktif.';
      } else {
        setBotPaused(false);
        console.log(`[INFO] Bot resumed by admin command from ${targetJid}`);
        replyText = '▶️ Bot aktif kembali. Auto-echo media sudah berjalan normal.';
      }
      break;
  }

  await sock.sendMessage(targetJid, { text: replyText }, { quoted: msg as WAMessage });
  return true;
}
