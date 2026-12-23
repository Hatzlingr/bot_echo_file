import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Gets the configured temporary directory, creating it if it does not exist.
 */
export function getTempDir(): string {
  const tempDir = process.env.TEMP_DIR || './temp';
  const resolved = path.resolve(tempDir);
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true });
  }
  return resolved;
}

/**
 * Sanitizes a file extension so it contains only safe alphanumeric characters.
 */
export function sanitizeExtension(ext?: string, fallbackExtension = 'bin'): string {
  const cleanExt = (ext || '')
    .replace(/^\.+/, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 16)
    .toLowerCase();

  if (cleanExt) {
    return cleanExt;
  }

  const cleanFallback = fallbackExtension
    .replace(/^\.+/, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 16)
    .toLowerCase();

  return cleanFallback || 'bin';
}

/**
 * Builds a unique, sanitized absolute path inside the temporary directory.
 */
export function createTempFilePath(
  originalFilename?: string,
  fallbackExtension = 'bin'
): string {
  const tempDir = getTempDir();
  const uniqueId = crypto.randomBytes(6).toString('hex');
  const timestamp = Date.now();

  let safeName: string;
  if (originalFilename) {
    // Strip any directory segments before extracting basename and extension
    const baseWithExt = path.basename(originalFilename);
    const rawExt = path.extname(baseWithExt);
    const rawBase = path.basename(baseWithExt, rawExt);
    const safeBase = rawBase.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100) || 'file';
    const safeExt = sanitizeExtension(rawExt, fallbackExtension);
    safeName = `${timestamp}_${uniqueId}_${safeBase}.${safeExt}`;
  } else {
    const safeExt = sanitizeExtension(undefined, fallbackExtension);
    safeName = `${timestamp}_${uniqueId}.${safeExt}`;
  }

  return path.join(tempDir, safeName);
}

/**
 * Saves a buffer to a unique temporary file and returns its absolute path.
 */
export async function saveBufferToTemp(
  buffer: Buffer,
  originalFilename?: string,
  fallbackExtension = 'bin'
): Promise<string> {
  const filePath = createTempFilePath(originalFilename, fallbackExtension);
  await fs.promises.writeFile(filePath, buffer);
  return filePath;
}

/**
 * Deletes a temporary file safely. Logs warning on error without crashing.
 */
export async function deleteTempFile(filePath: string | null | undefined): Promise<void> {
  if (!filePath) return;

  try {
    await fs.promises.unlink(filePath);
    console.log(`[INFO] Temporary file deleted: ${path.basename(filePath)}`);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return;
    }
    console.warn(`[WARN] Failed to delete temporary file ${filePath}:`, error);
  }
}

/**
 * Removes leftover temporary files in the temp directory (e.g. after a crash).
 */
export async function cleanupTempDir(): Promise<number> {
  const tempDir = getTempDir();
  let removedCount = 0;

  try {
    const entries = await fs.promises.readdir(tempDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }

      const fullPath = path.join(tempDir, entry.name);
      try {
        await fs.promises.unlink(fullPath);
        removedCount++;
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        if (err.code !== 'ENOENT') {
          console.warn(`[WARN] Failed to clean orphaned temp file ${fullPath}:`, error);
        }
      }
    }

    if (removedCount > 0) {
      console.log(`[INFO] Cleaned ${removedCount} orphaned temporary file(s)`);
    }
  } catch (error) {
    console.warn(`[WARN] Failed to scan temporary directory ${tempDir}:`, error);
  }

  return removedCount;
}
