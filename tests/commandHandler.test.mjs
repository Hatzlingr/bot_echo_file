import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAdminCommand,
  parseAdminNumbers,
  isAuthorizedAdmin,
  handleAdminCommand
} from '../dist/commandHandler.js';
import {
  isBotPaused,
  resetBotState,
  recordProcessedMedia,
  recordFailedMedia,
  recordRateLimited,
  formatUptime
} from '../dist/botState.js';

test('parseAdminCommand recognizes !status, !pause, !resume case-insensitively', () => {
  assert.equal(parseAdminCommand('!status'), '!status');
  assert.equal(parseAdminCommand('  !PAUSE  '), '!pause');
  assert.equal(parseAdminCommand('!Resume'), '!resume');
  assert.equal(parseAdminCommand('!unknown'), null);
  assert.equal(parseAdminCommand('hello'), null);
});

test('formatUptime formats seconds, minutes, hours, and days', () => {
  assert.equal(formatUptime(5000), '5s');
  assert.equal(formatUptime(65000), '1m 5s');
  assert.equal(formatUptime(3661000), '1h 1m 1s');
  assert.equal(formatUptime(90061000), '1d 1h 1m 1s');
});

test('isAuthorizedAdmin authorizes self-chat and configured ADMIN_NUMBERS only', () => {
  const sockUser = { id: '628111111111:12@s.whatsapp.net', lid: '99999999@lid' };
  const admins = parseAdminNumbers('628222222222');

  // Self-chat via phone JID -> allowed
  assert.equal(
    isAuthorizedAdmin(
      { key: { fromMe: true, remoteJid: '628111111111@s.whatsapp.net' } },
      sockUser,
      new Set()
    ),
    true
  );

  // Self-chat via LID -> allowed
  assert.equal(
    isAuthorizedAdmin(
      { key: { fromMe: true, remoteJid: '99999999@lid' } },
      sockUser,
      new Set()
    ),
    true
  );

  // Bot sending a message to someone else -> not authorized as self-chat command
  assert.equal(
    isAuthorizedAdmin(
      { key: { fromMe: true, remoteJid: '628333333333@s.whatsapp.net' } },
      sockUser,
      admins
    ),
    false
  );

  // Admin number -> allowed
  assert.equal(
    isAuthorizedAdmin(
      { key: { fromMe: false, remoteJid: '628222222222@s.whatsapp.net' } },
      sockUser,
      admins
    ),
    true
  );

  // Stranger -> denied
  assert.equal(
    isAuthorizedAdmin(
      { key: { fromMe: false, remoteJid: '628999999999@s.whatsapp.net' } },
      sockUser,
      admins
    ),
    false
  );
});

test('handleAdminCommand toggles pause/resume and replies with status quoted to command message', async () => {
  resetBotState(Date.now() - 125000);
  recordProcessedMedia();
  recordFailedMedia();
  recordRateLimited();

  const sent = [];
  const fakeSock = {
    user: { id: '628111111111:1@s.whatsapp.net' },
    sendMessage: async (jid, content, opts) => {
      sent.push({ jid, content, opts });
    }
  };
  const admins = parseAdminNumbers('628222222222');

  const pauseMsg = {
    key: { id: 'cmd-1', fromMe: false, remoteJid: '628222222222@s.whatsapp.net' }
  };
  assert.equal(
    await handleAdminCommand(fakeSock, pauseMsg, { conversation: '!pause' }, admins),
    true
  );
  assert.equal(isBotPaused(), true);
  assert.equal(sent[0].opts.quoted, pauseMsg);
  assert.match(sent[0].content.text, /dijeda/i);

  const statusMsg = {
    key: { id: 'cmd-2', fromMe: false, remoteJid: '628222222222@s.whatsapp.net' }
  };
  assert.equal(
    await handleAdminCommand(fakeSock, statusMsg, { conversation: '!status' }, admins),
    true
  );
  assert.match(sent[1].content.text, /Dijeda/);
  assert.match(sent[1].content.text, /1 sukses \| 1 gagal \| 1 rate-limited/);

  const resumeMsg = {
    key: { id: 'cmd-3', fromMe: false, remoteJid: '628222222222@s.whatsapp.net' }
  };
  assert.equal(
    await handleAdminCommand(fakeSock, resumeMsg, { conversation: '!resume' }, admins),
    true
  );
  assert.equal(isBotPaused(), false);
  assert.match(sent[2].content.text, /aktif kembali/i);

  // Unauthorized user trying !pause is ignored without toggling state or sending reply
  const strangerMsg = {
    key: { id: 'cmd-4', fromMe: false, remoteJid: '628999999999@s.whatsapp.net' }
  };
  assert.equal(
    await handleAdminCommand(fakeSock, strangerMsg, { conversation: '!pause' }, admins),
    true
  );
  assert.equal(isBotPaused(), false);
  assert.equal(sent.length, 3);
});
