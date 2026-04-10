/**
 * Returns a promise that resolves after a random delay between min and max ms.
 * All delays are non-integer and slightly skewed to mimic human timing variance.
 */
export function randomDelay(minMs: number, maxMs: number): Promise<void> {
  const base = Math.random() * (maxMs - minMs) + minMs;
  // Add micro-jitter: ±5% of the base value
  const jitter = base * 0.05 * (Math.random() * 2 - 1);
  const delay = Math.floor(base + jitter);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

/** Short human-like pause for individual UI interactions (0.5–2s) */
export function humanPause(): Promise<void> {
  return randomDelay(500, 2000);
}

/** Medium pause between page loads (2–5s) */
export function pagePause(): Promise<void> {
  return randomDelay(2000, 5000);
}

/** Full inter-request delay from env config (default 2–5 min) */
export function interRequestDelay(): Promise<void> {
  const min = parseInt(process.env.MIN_DELAY_MS || '120000', 10);
  const max = parseInt(process.env.MAX_DELAY_MS || '300000', 10);
  return randomDelay(min, max);
}

/** Pause after captcha/rate-limit detection (default 30 min) */
export function captchaPause(): Promise<void> {
  const ms = parseInt(process.env.CAPTCHA_PAUSE_MS || '1800000', 10);
  // Add ±10% jitter
  return randomDelay(ms * 0.9, ms * 1.1);
}
