import test from 'node:test';
import assert from 'node:assert/strict';
import {
  unwrapMessage,
  detectMedia,
  getSenderJid,
  parseAllowedNumbers,
  handleIncomingMessages
} from '../dist/messageHandler.js';
import { RateLimiter } from '../dist/rateLimiter.js';
import { resetBotState, setBotPaused, getBotStats } from '../dist/botState.js';

test('unwrapMessage unwraps ephemeral, viewOnce, viewOnceV2, viewOnceV2Extension, and documentWithCaption', () => {
  const innerAudio = { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true } };
  const nested = {
    ephemeralMessage: {
      message: {
        viewOnceMessageV2Extension: {
          message: innerAudio
        }
      }
    }
  };

  assert.deepEqual(unwrapMessage(nested), innerAudio);

  const docWrapped = {
    documentWithCaptionMessage: {
      message: {
        documentMessage: { mimetype: 'application/pdf', fileName: 'report.pdf' }
      }
    }
  };
  assert.equal(unwrapMessage(docWrapped)?.documentMessage?.fileName, 'report.pdf');
});

test('unwrapMessage does not unwrap editedMessage', () => {
  const edited = {
    editedMessage: {
      message: {
        protocolMessage: {
          editedMessage: {
            imageMessage: { mimetype: 'image/jpeg' }
          }
        }
      }
    }
  };

  const result = unwrapMessage(edited);
  assert.equal(detectMedia(result), null);
});

test('detectMedia extracts media metadata including ptt and protobuf Long fileLength', () => {
  const voiceNote = detectMedia({
    audioMessage: {
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
      fileLength: { toNumber: () => 24576 }
    }
  });

  assert.equal(voiceNote?.type, 'audio');
  assert.equal(voiceNote?.ptt, true);
  assert.equal(voiceNote?.fileLength, 24576);

  const textOnly = detectMedia({ conversation: 'hello' });
  assert.equal(textOnly, null);
});

test('getSenderJid blocks self, broadcast, newsletter, and groups by default', () => {
  assert.equal(getSenderJid({ key: { fromMe: true, remoteJid: '628123@s.whatsapp.net' } }), null);
  assert.equal(getSenderJid({ key: { fromMe: false, remoteJid: 'status@broadcast' } }), null);
  assert.equal(getSenderJid({ key: { fromMe: false, remoteJid: '12345@newsletter' } }), null);
  assert.equal(
    getSenderJid({ key: { fromMe: false, remoteJid: '120363000000@g.us' } }, { allowGroups: false }),
    null
  );
  assert.equal(
    getSenderJid({ key: { fromMe: false, remoteJid: '120363000000@g.us' } }, { allowGroups: true }),
    '120363000000@g.us'
  );
});

test('getSenderJid respects allowedNumbers including LID remoteJidAlt', () => {
  const allowed = parseAllowedNumbers('+62 812-3456-7890, 6289876543210');
  assert.deepEqual([...allowed], ['6281234567890', '6289876543210']);

  assert.equal(
    getSenderJid(
      { key: { fromMe: false, remoteJid: '6281234567890@s.whatsapp.net' } },
      { allowGroups: false, allowedNumbers: allowed }
    ),
    '6281234567890@s.whatsapp.net'
  );

  assert.equal(
    getSenderJid(
      {
        key: {
          fromMe: false,
          remoteJid: '12345678901234@lid',
          remoteJidAlt: '6289876543210@s.whatsapp.net'
        }
      },
      { allowGroups: false, allowedNumbers: allowed }
    ),
    '12345678901234@lid'
  );

  assert.equal(
    getSenderJid(
      { key: { fromMe: false, remoteJid: '6280000000000@s.whatsapp.net' } },
      { allowGroups: false, allowedNumbers: allowed }
    ),
    null
  );
});

test('handleIncomingMessages skips media while paused and enforces per-user rate limit with ❌ reaction', async () => {
  resetBotState();
  const limiter = new RateLimiter({ maxRequests: 1, windowMs: 60000 });
  const sent = [];
  const detected = [];

  const fakeSock = {
    user: { id: '628111111111:1@s.whatsapp.net' },
    sendMessage: async (jid, payload) => {
      sent.push({ jid, payload });
    }
  };

  const makeImageMsg = (id) => ({
    key: { id, fromMe: false, remoteJid: '628555555555@s.whatsapp.net' },
    message: { imageMessage: { mimetype: 'image/jpeg' } }
  });

  // When paused, media is skipped completely
  setBotPaused(true);
  await handleIncomingMessages(
    fakeSock,
    { type: 'notify', messages: [makeImageMsg('img-paused')] },
    async (_sock, _msg, sender) => {
      detected.push(sender);
    },
    limiter
  );
  assert.equal(detected.length, 0);

  // Resume bot: 1st media allowed, 2nd media rate-limited with ❌ reaction
  setBotPaused(false);
  await handleIncomingMessages(
    fakeSock,
    { type: 'notify', messages: [makeImageMsg('img-1'), makeImageMsg('img-2')] },
    async (_sock, _msg, sender) => {
      detected.push(sender);
    },
    limiter
  );

  assert.equal(detected.length, 1);
  assert.equal(getBotStats().rateLimitedCount, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].payload, {
    react: {
      text: '❌',
      key: { id: 'img-2', fromMe: false, remoteJid: '628555555555@s.whatsapp.net' }
    }
  });
});
