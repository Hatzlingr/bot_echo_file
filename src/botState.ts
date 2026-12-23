export interface BotStats {
  startedAt: number;
  uptimeMs: number;
  paused: boolean;
  processedCount: number;
  failedCount: number;
  rateLimitedCount: number;
}

let startedAt = Date.now();
let paused = false;
let processedCount = 0;
let failedCount = 0;
let rateLimitedCount = 0;

export function isBotPaused(): boolean {
  return paused;
}

export function setBotPaused(value: boolean): void {
  paused = value;
}

export function recordProcessedMedia(): void {
  processedCount += 1;
}

export function recordFailedMedia(): void {
  failedCount += 1;
}

export function recordRateLimited(): void {
  rateLimitedCount += 1;
}

export function getBotStats(now: number = Date.now()): BotStats {
  return {
    startedAt,
    uptimeMs: Math.max(0, now - startedAt),
    paused,
    processedCount,
    failedCount,
    rateLimitedCount
  };
}

/**
 * Formats milliseconds into a compact human-readable uptime string (e.g. "2h 15m 4s").
 */
export function formatUptime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0 || days > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);

  return parts.join(' ');
}

/**
 * Resets runtime counters and pause state (primarily for testing).
 */
export function resetBotState(now: number = Date.now()): void {
  startedAt = now;
  paused = false;
  processedCount = 0;
  failedCount = 0;
  rateLimitedCount = 0;
}
