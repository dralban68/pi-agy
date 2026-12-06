import assert from "node:assert/strict";
import { it } from "node:test";
import { recentProviderQuota, recordProviderQuota } from "../extensions/lib/provider-quota.js";
import type { AgyQuotaEntry, AgyUsageSnapshot } from "../extensions/lib/usage.js";

const now = Date.parse("2026-10-10T12:00:00Z");
const model = "gemini-4-neon-low";
const snapshot = (...models: AgyQuotaEntry[]): AgyUsageSnapshot => ({ fetched_at: new Date(now).toISOString(), models });

it("reports low or exhausted only for a matching model in the same workspace", () => {
  const dir = "quota-fixture-match";
  recordProviderQuota(dir, snapshot({ model: "Gemini Models", remaining_fraction: 0.1 }), now);
  assert.equal(recentProviderQuota(dir, model, now), "low");
  assert.equal(recentProviderQuota(dir, "claude-sonnet-5-5", now), undefined);
  assert.equal(recentProviderQuota("another-workspace", model, now), undefined);

  recordProviderQuota(dir, snapshot(
    { model: "Gemini Models", window: "weekly", remaining_fraction: 0.02 },
    { model, window: "five-hour", remaining_requests: 0 },
  ), now);
  assert.equal(recentProviderQuota(dir, model, now), "exhausted");
  recordProviderQuota(dir, snapshot({ model, remaining_fraction: 0.11 }, { model, remaining_requests: 1 }), now);
  assert.equal(recentProviderQuota(dir, model, now), undefined);
});

it("ignores stale, reset, and unsuccessful observations", () => {
  const dir = "quota-fixture-freshness";
  recordProviderQuota(dir, snapshot({ model, remaining_fraction: 0 }), now);
  assert.equal(recentProviderQuota(dir, model, now + 59_999), "exhausted");
  assert.equal(recentProviderQuota(dir, model, now + 60_000), undefined);
  assert.equal(recentProviderQuota(dir, model, now - 1), undefined);

  const reset = new Date(now + 4_000).toISOString();
  recordProviderQuota(dir, snapshot({ model, remaining_fraction: 0, reset_at: reset }), now);
  assert.equal(recentProviderQuota(dir, model, now + 3_999), "exhausted");
  assert.equal(recentProviderQuota(dir, model, now + 4_000), undefined);
  recordProviderQuota(dir, { ...snapshot({ model, remaining_fraction: 0 }), error: "probe failed" }, now);
  assert.equal(recentProviderQuota(dir, model, now), undefined);
});
