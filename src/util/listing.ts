/**
 * Validation shared by the listing stores.
 *
 * Paging values follow the same contract as the redeem floor: an invalid value
 * is rejected with {@link RangeError} before any store is read.
 */

import type { ListRedemptionsOptions } from "../redemption.ts";

/**
 * Listing options with defaults applied and invalid values rejected.
 */
export interface ResolvedListRedemptionsOptions {
  /** Maximum number of records, or `undefined` for no limit. */
  readonly limit: number | undefined;

  /** Number of records to skip after ordering. */
  readonly offset: number;

  /** Sort direction for `redeemedAt` and the id tie-break. */
  readonly order: "asc" | "desc";
}

/**
 * Validate listing options and apply defaults.
 *
 * Throws {@link RangeError} for a `limit` or `offset` that is not a
 * non-negative integer.
 */
export function resolveListRedemptionsOptions(
  options?: ListRedemptionsOptions,
): ResolvedListRedemptionsOptions {
  return {
    limit: resolvePageValue(options?.limit, "limit"),
    offset: resolvePageValue(options?.offset, "offset") ?? 0,
    order: options?.order ?? "asc",
  };
}

function resolvePageValue(value: number | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }

  return value;
}
