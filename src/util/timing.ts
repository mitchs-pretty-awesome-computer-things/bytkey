/**
 * Wall-clock floor shared by verification and redemption.
 *
 * The floor is a timing-oracle defense, not a rate limit: it hides which path a
 * call took without limiting how often a caller may call. Atomicity across
 * concurrent redemptions is the store's job; a delay cannot provide it.
 */

import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

/** Largest delay a numeric timer accepts; longer waits are split into chunks. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Validate a caller-supplied floor, defaulting it to 0.
 *
 * Throws {@link RangeError} for anything that is not a finite, non-negative
 * number, so callers can reject the option before a timer starts.
 */
export function resolveMinDelay(minDelayMs: number | undefined): number {
  if (minDelayMs === undefined) {
    return 0;
  }

  if (!Number.isFinite(minDelayMs) || minDelayMs < 0) {
    throw new RangeError("minDelayMs must be a finite, non-negative number");
  }

  return minDelayMs;
}

async function waitForFloor(startedAt: number, minDelayMs: number): Promise<void> {
  const deadline = startedAt + minDelayMs;

  for (;;) {
    const remaining = deadline - performance.now();

    if (remaining <= 0) {
      return;
    }

    await sleep(Math.min(remaining, MAX_TIMER_DELAY_MS));
  }
}

/**
 * Run `body` and settle only after `minDelayMs` have elapsed since entry.
 *
 * The floor covers the whole call, success and every failure, so elapsed time
 * says nothing about which path was taken.
 */
export async function withMinDelay<T>(
  minDelayMs: number | undefined,
  body: () => Promise<T>,
): Promise<T> {
  const floorMs = resolveMinDelay(minDelayMs);
  const startedAt = performance.now();

  try {
    return await body();
  } finally {
    await waitForFloor(startedAt, floorMs);
  }
}
