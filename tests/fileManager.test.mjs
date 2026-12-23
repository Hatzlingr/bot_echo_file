import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  sanitizeExtension,
  createTempFilePath,
  saveBufferToTemp,
  deleteTempFile,
  cleanupTempDir
} from '../dist/fileManager.js';

test('sanitizeExtension strips unsafe characters and falls back cleanly', () => {
  assert.equal(sanitizeExtension('.PDF', 'bin'), 'pdf');
  assert.equal(sanitizeExtension('.a:b*?/..', 'bin'), 'ab');
  assert.equal(sanitizeExtension('.***', 'jpg'), 'jpg');
  assert.equal(sanitizeExtension(undefined, '..ogg'), 'ogg');
});

test('createTempFilePath prevents path traversal and sanitizes extension', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-test-'));
  const prevTempDir = process.env.TEMP_DIR;
  process.env.TEMP_DIR = tempRoot;

  try {
    const filePath = createTempFilePath('../../etc/evil name.p:df*', 'bin');
    assert.equal(path.dirname(filePath), path.resolve(tempRoot));
    assert.ok(path.basename(filePath).endsWith('_evil_name.pdf'));
  } finally {
    if (prevTempDir === undefined) {
      delete process.env.TEMP_DIR;
    } else {
      process.env.TEMP_DIR = prevTempDir;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('saveBufferToTemp, deleteTempFile, and cleanupTempDir manage files safely', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-test-'));
  const prevTempDir = process.env.TEMP_DIR;
  process.env.TEMP_DIR = tempRoot;

  try {
    const file1 = await saveBufferToTemp(Buffer.from('hello'), 'sample.txt', 'txt');
    assert.equal(fs.existsSync(file1), true);

    await deleteTempFile(file1);
    assert.equal(fs.existsSync(file1), false);

    // Deleting an already-deleted file should not throw
    await deleteTempFile(file1);

    // Orphan cleanup should delete leftover files
    await saveBufferToTemp(Buffer.from('orphan-1'), 'a.bin', 'bin');
    await saveBufferToTemp(Buffer.from('orphan-2'), 'b.bin', 'bin');
    const removed = await cleanupTempDir();
    assert.equal(removed, 2);
    assert.deepEqual(fs.readdirSync(tempRoot), []);
  } finally {
    if (prevTempDir === undefined) {
      delete process.env.TEMP_DIR;
    } else {
      process.env.TEMP_DIR = prevTempDir;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
