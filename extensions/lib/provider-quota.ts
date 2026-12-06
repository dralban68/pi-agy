import * as path from "node:path";
import { findAgyQuotaEntries, isAgyQuotaExhausted, type AgyUsageSnapshot } from "./usage.js";

const MAX_WORKSPACES = 32;
const MAX_AGE_MS = 60_000;
const LOW_QUOTA_FRACTION = 0.1;
const observed = new Map<string, { snapshot: AgyUsageSnapshot; at: number }>();

/** Retain only successful observations from an existing read-only `/usage` probe. */
export function recordProviderQuota(dir: string, snapshot: AgyUsageSnapshot | undefined, now = Date.now()): void {
  const key = path.resolve(dir);
  observed.delete(key);
  if (!snapshot || snapshot.error || !snapshot.models.length) return;
  observed.set(key, { snapshot: { fetched_at: snapshot.fetched_at, models: snapshot.models }, at: now });
  if (observed.size > MAX_WORKSPACES) {
    const oldest = observed.keys().next();
    if (!oldest.done) observed.delete(oldest.value);
  }
}

/** This lookup never starts a CLI process and makes no claim after a known reset. */
export function recentProviderQuota(dir: string, model: string, now = Date.now()): "low" | "exhausted" | undefined {
  const receipt = observed.get(path.resolve(dir));
  if (!receipt || now < receipt.at || now - receipt.at >= MAX_AGE_MS) return undefined;
  const entries = findAgyQuotaEntries(receipt.snapshot, model).filter(({ reset_at }) => {
    const reset = reset_at ? Date.parse(reset_at) : NaN;
    return !Number.isFinite(reset) || reset > now;
  });
  if (entries.some(isAgyQuotaExhausted)) return "exhausted";
  if (entries.some(({ remaining_fraction: fraction }) => {
    if (fraction === undefined || fraction <= 0) return false;
    return (fraction > 1 ? fraction / 100 : fraction) <= LOW_QUOTA_FRACTION;
  })) return "low";
  return undefined;
}
