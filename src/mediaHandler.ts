import fs from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  downloadMediaMessage,
  downloadContentFromMessage,
  DownloadableMessage,
  proto,
  WASocket,
  MediaType,
  WAMessage,
  WAMessageKey
} from '@whiskeysockets/baileys';
import pino from 'pino';
import type { DetectedMedia, SupportedMediaType } from './messageHandler.js';
import { createTempFilePath, deleteTempFile } from './fileManager.js';
import { recordFailedMedia, recordProcessedMedia } from './botState.js';

const DEFAULT_MAX_FILE_SIZE_MB = 50;

/**
 * Normalizes a MIME type by stripping parameters (e.g. "; codecs=opus") and lowercasing.
 */
export function normalizeMimeType(mimetype: string): string {
  return mimetype.split(';')[0].trim().toLowerCase();
}

/**
 * Maps MIME types or media categories to default file extensions.
 */
export function getDefaultExtension(type: SupportedMediaType, mimetype: string): string {
  const normalizedMime = normalizeMimeType(mimetype);
  const mimeMap: Record<string, string> = {
    'application/pdf': 'pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'text/plain': 'txt',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/3gpp': '3gp',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/ogg': 'ogg',
    'audio/aac': 'aac',
    'audio/wav': 'wav',
    'audio/webm': 'webm'
  };

  if (mimeMap[normalizedMime]) {
    return mimeMap[normalizedMime];
  }

  switch (type) {
    case 'document':
      return 'bin';
    case 'image':
      return 'jpg';
    case 'video':
      return 'mp4';
    case 'audio':
      return 'mp3';
    default:
      return 'bin';
  }
}

/**
 * Returns the maximum permitted media size in bytes (default 50 MB).
 * Set MAX_FILE_SIZE_MB=0 to disable the size limit.
 */
export function getMaxFileSizeBytes(raw?: string): number {
  const value = raw ?? process.env.MAX_FILE_SIZE_MB;
  if (value === undefined || value.trim() === '') {
    return DEFAULT_MAX_FILE_SIZE_MB * 1024 * 1024;
  }

  const parsed = Number(value);
  if (parsed === 0) {
    return Number.POSITIVE_INFINITY;
  }
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_MAX_FILE_SIZE_MB * 1024 * 1024;
  }

  return Math.floor(parsed * 1024 * 1024);
}

/**
 * Sends a reaction emoji to a WhatsApp message without crashing on failure.
 */
export async function sendReaction(
  sock: WASocket,
  msg: proto.IWebMessageInfo,
  emoji: string
): Promise<void> {
  const key = msg.key as WAMessageKey | undefined;
  if (!key?.remoteJid || !key?.id) {
    return;
  }

  try {
    await sock.sendMessage(key.remoteJid, {
      react: {
        text: emoji,
        key
      }
    });
  } catch (error) {
    console.warn(`[WARN] Failed to send reaction "${emoji}":`, error);
  }
}

/**
 * Transform stream that enforces a maximum byte count while streaming to disk.
 */
function createByteLimitTransform(maxBytes: number): Transform {
  let bytesReceived = 0;

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytesReceived += chunk.length;
      if (bytesReceived > maxBytes) {
        callback(new Error(`Media stream exceeded maximum allowed size of ${maxBytes} bytes`));
        return;
      }
      callback(null, chunk);
    }
  });
}

/**
 * Downloads media from a WhatsApp message directly to disk via streaming.
 * Uses downloadMediaMessage with reuploadRequest support, with fallback to downloadContentFromMessage.
 */
export async function downloadMediaToFile(
  sock: WASocket,
  msg: proto.IWebMessageInfo,
  media: DetectedMedia,
  destinationPath: string,
  maxBytes: number = getMaxFileSizeBytes()
): Promise<void> {
  if (media.fileLength !== undefined && media.fileLength > maxBytes) {
    const sizeMb = (media.fileLength / (1024 * 1024)).toFixed(2);
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(2);
    throw new Error(`Media size (${sizeMb} MB) exceeds limit (${limitMb} MB)`);
  }

  const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });
  let sourceStream: NodeJS.ReadableStream;

  try {
    sourceStream = await downloadMediaMessage(
      msg as WAMessage,
      'stream',
      {},
      {
        logger,
        reuploadRequest: sock.updateMediaMessage
      }
    );
  } catch {
    // Fallback: download directly from media message stream
    sourceStream = await downloadContentFromMessage(
      media.mediaMessage as DownloadableMessage,
      media.type as MediaType
    );
  }

  const writeStream = fs.createWriteStream(destinationPath);
  if (Number.isFinite(maxBytes)) {
    await pipeline(sourceStream, createByteLimitTransform(maxBytes), writeStream);
  } else {
    await pipeline(sourceStream, writeStream);
  }
}

/**
 * Sends the media file back to the original sender by streaming directly from disk,
 * optionally quoting the original incoming message.
 */
export async function sendEchoMedia(
  sock: WASocket,
  senderJid: string,
  filePath: string,
  media: DetectedMedia,
  quotedMsg?: proto.IWebMessageInfo
): Promise<void> {
  const sendOptions = quotedMsg ? { quoted: quotedMsg as WAMessage } : undefined;

  switch (media.type) {
    case 'document':
      await sock.sendMessage(
        senderJid,
        {
          document: { url: filePath },
          mimetype: media.mimetype,
          fileName: media.filename || 'file'
        },
        sendOptions
      );
      break;

    case 'image':
      await sock.sendMessage(
        senderJid,
        {
          image: { url: filePath },
          mimetype: media.mimetype
        },
        sendOptions
      );
      break;

    case 'video':
      await sock.sendMessage(
        senderJid,
        {
          video: { url: filePath },
          mimetype: media.mimetype
        },
        sendOptions
      );
      break;

    case 'audio':
      await sock.sendMessage(
        senderJid,
        {
          audio: { url: filePath },
          mimetype: media.mimetype,
          ptt: Boolean(media.ptt)
        },
        sendOptions
      );
      break;
  }
}

/**
 * Core media processing pipeline:
 * try { validate size -> react ⏳ -> stream to temp -> echo quoted from disk -> react ✅ }
 * catch { react ❌ } finally { cleanup temp }
 */
export async function processAndEchoMedia(
  sock: WASocket,
  msg: proto.IWebMessageInfo,
  senderJid: string,
  media: DetectedMedia
): Promise<void> {
  let tempFilePath: string | null = null;

  try {
    const maxBytes = getMaxFileSizeBytes();
    if (media.fileLength !== undefined && media.fileLength > maxBytes) {
      const sizeMb = (media.fileLength / (1024 * 1024)).toFixed(2);
      const limitMb = (maxBytes / (1024 * 1024)).toFixed(2);
      console.warn(`[WARN] Skipping media from ${senderJid}: size ${sizeMb} MB exceeds limit (${limitMb} MB)`);
      recordFailedMedia();
      await sendReaction(sock, msg, '❌');
      return;
    }

    await sendReaction(sock, msg, '⏳');

    const fallbackExt = getDefaultExtension(media.type, media.mimetype);
    tempFilePath = createTempFilePath(media.filename, fallbackExt);

    console.log('[INFO] Downloading media to temporary storage');
    await downloadMediaToFile(sock, msg, media, tempFilePath, maxBytes);

    console.log('[INFO] Sending media');
    await sendEchoMedia(sock, senderJid, tempFilePath, media, msg);
    recordProcessedMedia();
    await sendReaction(sock, msg, '✅');
    console.log('[INFO] Media sent successfully');
  } catch (error) {
    recordFailedMedia();
    console.error('[ERROR] Failed to process or send media:', error);
    await sendReaction(sock, msg, '❌');
  } finally {
    await deleteTempFile(tempFilePath);
  }
}
