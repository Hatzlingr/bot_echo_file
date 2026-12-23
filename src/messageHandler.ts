import { proto, WASocket, WAMessageKey } from '@whiskeysockets/baileys';
import { isBotPaused, recordRateLimited } from './botState.js';
import { handleAdminCommand } from './commandHandler.js';
import { sendReaction } from './mediaHandler.js';
import { defaultRateLimiter, RateLimiter } from './rateLimiter.js';

export type SupportedMediaType = 'document' | 'image' | 'video' | 'audio';

export interface DetectedMedia {
  type: SupportedMediaType;
  mimetype: string;
  filename?: string;
  fileLength?: number;
  ptt?: boolean;
  mediaMessage:
    | proto.Message.IDocumentMessage
    | proto.Message.IImageMessage
    | proto.Message.IVideoMessage
    | proto.Message.IAudioMessage;
}

export interface SenderFilterOptions {
  allowGroups?: boolean;
  allowedNumbers?: Set<string>;
}

/**
 * Parses protobuf fileLength (number or Long) into a safe JS number.
 */
function parseFileLength(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (
    value &&
    typeof value === 'object' &&
    'toNumber' in value &&
    typeof (value as { toNumber: unknown }).toNumber === 'function'
  ) {
    const num = (value as { toNumber: () => number }).toNumber();
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  }
  return undefined;
}

/**
 * Unwraps message payload from WhatsApp container wrappers
 * (ephemeral messages, view-once including voice notes, document with caption).
 * Note: editedMessage is intentionally not unwrapped so caption edits do not re-trigger echoing.
 */
export function unwrapMessage(msg?: proto.IMessage | null): proto.IMessage | null {
  if (!msg) return null;

  if (msg.ephemeralMessage?.message) {
    return unwrapMessage(msg.ephemeralMessage.message);
  }
  if (msg.viewOnceMessage?.message) {
    return unwrapMessage(msg.viewOnceMessage.message);
  }
  if (msg.viewOnceMessageV2?.message) {
    return unwrapMessage(msg.viewOnceMessageV2.message);
  }
  if (msg.viewOnceMessageV2Extension?.message) {
    return unwrapMessage(msg.viewOnceMessageV2Extension.message);
  }
  if (msg.documentWithCaptionMessage?.message) {
    return unwrapMessage(msg.documentWithCaptionMessage.message);
  }

  return msg;
}

/**
 * Inspects an unwrapped message and returns detected media metadata,
 * or null if the message contains no supported media (e.g. text-only).
 */
export function detectMedia(msg?: proto.IMessage | null): DetectedMedia | null {
  if (!msg) return null;

  if (msg.documentMessage) {
    return {
      type: 'document',
      mimetype: msg.documentMessage.mimetype || 'application/octet-stream',
      filename: msg.documentMessage.fileName || undefined,
      fileLength: parseFileLength(msg.documentMessage.fileLength),
      mediaMessage: msg.documentMessage
    };
  }

  if (msg.imageMessage) {
    return {
      type: 'image',
      mimetype: msg.imageMessage.mimetype || 'image/jpeg',
      filename: undefined,
      fileLength: parseFileLength(msg.imageMessage.fileLength),
      mediaMessage: msg.imageMessage
    };
  }

  if (msg.videoMessage) {
    return {
      type: 'video',
      mimetype: msg.videoMessage.mimetype || 'video/mp4',
      filename: undefined,
      fileLength: parseFileLength(msg.videoMessage.fileLength),
      mediaMessage: msg.videoMessage
    };
  }

  if (msg.audioMessage) {
    return {
      type: 'audio',
      mimetype: msg.audioMessage.mimetype || 'audio/ogg',
      filename: undefined,
      fileLength: parseFileLength(msg.audioMessage.fileLength),
      ptt: Boolean(msg.audioMessage.ptt),
      mediaMessage: msg.audioMessage
    };
  }

  return null;
}

/**
 * Parses a comma-separated list of allowed phone numbers into normalized digits.
 */
export function parseAllowedNumbers(raw?: string): Set<string> {
  const value = raw ?? process.env.ALLOWED_NUMBERS ?? '';
  const numbers = value
    .split(',')
    .map((entry) => entry.replace(/[^0-9]/g, ''))
    .filter(Boolean);
  return new Set(numbers);
}

/**
 * Extracts normalized phone digits from a WhatsApp JID (e.g. 628123456:1@s.whatsapp.net -> 628123456).
 */
function extractPhoneFromJid(jid?: string | null): string | null {
  if (!jid || (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@c.us'))) {
    return null;
  }
  const userPart = jid.split('@')[0]?.split(':')[0] || '';
  const digits = userPart.replace(/[^0-9]/g, '');
  return digits || null;
}

/**
 * Derives the sender JID from an incoming message.
 * Returns null if the message originated from the bot itself, is a broadcast/newsletter,
 * is a disallowed group chat, or does not match ALLOWED_NUMBERS when configured.
 */
export function getSenderJid(
  msg: proto.IWebMessageInfo,
  options: SenderFilterOptions = {}
): string | null {
  // Self-message protection: never respond to own messages
  if (!msg.key || msg.key.fromMe) {
    return null;
  }

  const key = msg.key as WAMessageKey;
  const jid = key.remoteJid;
  if (
    !jid ||
    jid === 'status@broadcast' ||
    jid.endsWith('@broadcast') ||
    jid.endsWith('@newsletter')
  ) {
    return null;
  }

  const allowGroups =
    options.allowGroups ?? (process.env.ALLOW_GROUPS?.toLowerCase() === 'true');
  const isGroup = jid.endsWith('@g.us');
  if (isGroup && !allowGroups) {
    return null;
  }

  const allowedNumbers = options.allowedNumbers ?? parseAllowedNumbers();
  if (allowedNumbers.size > 0) {
    const candidateJids = isGroup
      ? [key.participant, key.participantAlt]
      : [key.remoteJid, key.remoteJidAlt];

    const matched = candidateJids.some((candidate) => {
      const phone = extractPhoneFromJid(candidate);
      return phone !== null && allowedNumbers.has(phone);
    });

    if (!matched) {
      return null;
    }
  }

  return jid;
}

/**
 * Computes the per-user key for rate limiting (per participant in groups, per sender in 1-on-1).
 */
export function getRateLimitKey(msg: proto.IWebMessageInfo, senderJid: string): string {
  const key = msg.key as WAMessageKey | undefined;
  if (senderJid.endsWith('@g.us')) {
    return key?.participantAlt || key?.participant || senderJid;
  }
  return key?.remoteJidAlt || senderJid;
}

export type MediaCallback = (
  sock: WASocket,
  msg: proto.IWebMessageInfo,
  senderJid: string,
  media: DetectedMedia
) => Promise<void>;

/**
 * Handles incoming messages event ('messages.upsert').
 * Routes admin commands (!status, !pause, !resume), enforces pause state & per-user rate limits,
 * detects media, ignores text-only/group (unless allowed)/self messages, and logs media metadata.
 */
export async function handleIncomingMessages(
  sock: WASocket,
  upsert: { messages: proto.IWebMessageInfo[]; type: string },
  onMediaDetected?: MediaCallback,
  rateLimiter: RateLimiter = defaultRateLimiter
): Promise<void> {
  // Only process notification events for incoming messages
  if (upsert.type !== 'notify') {
    return;
  }

  for (const msg of upsert.messages) {
    try {
      // 1. Unwrap message content first (needed for both commands and media)
      const unwrapped = unwrapMessage(msg.message);
      if (!unwrapped) {
        continue;
      }

      // 2. Check admin control commands (!status, !pause, !resume)
      const handledCommand = await handleAdminCommand(sock, msg, unwrapped);
      if (handledCommand) {
        continue;
      }

      // 3. Validate origin and identify sender (handles self, broadcast, group, and allowlist)
      const sender = getSenderJid(msg);
      if (!sender) {
        continue;
      }

      // 4. Detect media
      const media = detectMedia(unwrapped);
      if (!media) {
        // Ignore text-only or unsupported messages
        continue;
      }

      // 5. Respect paused state
      if (isBotPaused()) {
        console.log(`[INFO] Bot is paused, ignoring incoming media from ${sender}`);
        continue;
      }

      // 6. Enforce per-user rate limit
      const rateLimitKey = getRateLimitKey(msg, sender);
      const rateStatus = rateLimiter.checkAndConsume(rateLimitKey);
      if (!rateStatus.allowed) {
        recordRateLimited();
        console.warn(
          `[WARN] Rate limit exceeded for ${rateLimitKey} (retry in ${rateStatus.retryAfterSec}s)`
        );
        await sendReaction(sock, msg, '❌');
        continue;
      }

      // 7. Log basic media metadata
      console.log('[INFO] Media received');
      console.log(`[INFO] Sender: ${sender}`);
      console.log(`[INFO] Type: ${media.type}`);
      if (media.filename) {
        console.log(`[INFO] Filename: ${media.filename}`);
      }
      console.log(`[INFO] MIME type: ${media.mimetype}`);

      // Pass to media processor callback if registered
      if (onMediaDetected) {
        await onMediaDetected(sock, msg, sender, media);
      }
    } catch (error) {
      // Individual message failure must never crash the bot
      console.error('[ERROR] Error handling incoming message:', error);
    }
  }
}
