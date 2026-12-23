import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMimeType,
  getDefaultExtension,
  getMaxFileSizeBytes,
  sendEchoMedia,
  sendReaction,
  processAndEchoMedia
} from '../dist/mediaHandler.js';
import { resetBotState, getBotStats } from '../dist/botState.js';

test('normalizeMimeType and getDefaultExtension handle parameterized audio MIME types', () => {
  assert.equal(normalizeMimeType('audio/ogg; codecs=opus'), 'audio/ogg');
  assert.equal(getDefaultExtension('audio', 'audio/ogg; codecs=opus'), 'ogg');
  assert.equal(getDefaultExtension('audio', 'AUDIO/MPEG; charset=binary'), 'mp3');
  assert.equal(getDefaultExtension('document', 'application/unknown'), 'bin');
});

test('getMaxFileSizeBytes parses defaults, custom values, and unlimited (0)', () => {
  assert.equal(getMaxFileSizeBytes(''), 50 * 1024 * 1024);
  assert.equal(getMaxFileSizeBytes('10'), 10 * 1024 * 1024);
  assert.equal(getMaxFileSizeBytes('0'), Number.POSITIVE_INFINITY);
  assert.equal(getMaxFileSizeBytes('-5'), 50 * 1024 * 1024);
  assert.equal(getMaxFileSizeBytes('invalid'), 50 * 1024 * 1024);
});

test('sendReaction sends react payload and ignores errors gracefully', async () => {
  const calls = [];
  const fakeSock = {
    sendMessage: async (jid, payload) => {
      calls.push({ jid, payload });
    }
  };
  const msg = { key: { id: 'm-1', fromMe: false, remoteJid: '628123@s.whatsapp.net' } };

  await sendReaction(fakeSock, msg, '⏳');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload, {
    react: { text: '⏳', key: msg.key }
  });
});

test('sendEchoMedia streams from disk via { url }, quotes original message, and preserves ptt', async () => {
  const sentCalls = [];
  const fakeSock = {
    sendMessage: async (jid, payload, options) => {
      sentCalls.push({ jid, payload, options });
    }
  };

  const originalMsg = {
    key: { id: 'orig-1', fromMe: false, remoteJid: '628123@s.whatsapp.net' }
  };

  await sendEchoMedia(
    fakeSock,
    '628123@s.whatsapp.net',
    '/tmp/note.ogg',
    {
      type: 'audio',
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
      mediaMessage: {}
    },
    originalMsg
  );

  assert.equal(sentCalls.length, 1);
  assert.deepEqual(sentCalls[0].payload, {
    audio: { url: '/tmp/note.ogg' },
    mimetype: 'audio/ogg; codecs=opus',
    ptt: true
  });
  assert.equal(sentCalls[0].options?.quoted, originalMsg);

  await sendEchoMedia(
    fakeSock,
    '628123@s.whatsapp.net',
    '/tmp/doc.pdf',
    {
      type: 'document',
      mimetype: 'application/pdf',
      filename: 'invoice.pdf',
      mediaMessage: {}
    },
    originalMsg
  );

  assert.deepEqual(sentCalls[1].payload, {
    document: { url: '/tmp/doc.pdf' },
    mimetype: 'application/pdf',
    fileName: 'invoice.pdf'
  });
  assert.equal(sentCalls[1].options?.quoted, originalMsg);
});

test('processAndEchoMedia skips oversized files, reacts with ❌, and increments failed counter', async () => {
  resetBotState();
  const prevLimit = process.env.MAX_FILE_SIZE_MB;
  process.env.MAX_FILE_SIZE_MB = '1';

  const calls = [];
  const fakeSock = {
    sendMessage: async (jid, payload) => {
      calls.push({ jid, payload });
    }
  };
  const msg = { key: { id: 'big-1', fromMe: false, remoteJid: '628123@s.whatsapp.net' } };

  try {
    await processAndEchoMedia(fakeSock, msg, '628123@s.whatsapp.net', {
      type: 'video',
      mimetype: 'video/mp4',
      fileLength: 5 * 1024 * 1024,
      mediaMessage: {}
    });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].payload, {
      react: { text: '❌', key: msg.key }
    });
    assert.equal(getBotStats().failedCount, 1);
  } finally {
    if (prevLimit === undefined) {
      delete process.env.MAX_FILE_SIZE_MB;
    } else {
      process.env.MAX_FILE_SIZE_MB = prevLimit;
    }
  }
});
