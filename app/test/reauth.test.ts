import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatDurationShort, formatSessionLength, getReauthStatus } from "../src/utils/reauth";

const NOW = Date.parse("2026-12-11T20:00:00Z");

describe("re-authentication countdown", () => {
  it("formats hours and minutes, rounding down", () => {
    assert.equal(formatDurationShort(9 * 3600_000 + 41 * 60_000 + 59_000), "9h 41m");
    assert.equal(formatDurationShort(29 * 60_000), "29m");
    assert.equal(formatDurationShort(30_000), "under 1m");
    assert.equal(formatDurationShort(50 * 3600_000), "2d 2h");
  });

  it("reports ok / warn (< 30 min) / expired / unknown", () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    assert.deepEqual(getReauthStatus(at(9 * 3600_000 + 41 * 60_000), NOW), {
      state: "ok",
      remainingMs: 9 * 3600_000 + 41 * 60_000,
      countdown: "9h 41m",
      label: "Signed in · re-authenticate in 9h 41m",
    });
    assert.equal(
      getReauthStatus(at(3 * 3600_000), NOW, { estimated: true }).label,
      "Signed in · re-authenticate in ~3h 0m",
    );
    assert.equal(getReauthStatus(at(29 * 60_000), NOW).state, "warn");
    assert.equal(getReauthStatus(at(30 * 60_000), NOW).state, "ok");
    const expired = getReauthStatus(at(-1), NOW);
    assert.equal(expired.state, "expired");
    assert.equal(expired.label, "Signed out – Sign in");
    assert.equal(getReauthStatus(null, NOW).state, "unknown");
    assert.equal(getReauthStatus("garbage", NOW).state, "unknown");
  });
});

describe("session length", () => {
  it("formats hours and days", () => {
    assert.equal(formatSessionLength(12 * 3600), "12 hours");
    assert.equal(formatSessionLength(3600), "1 hour");
    assert.equal(formatSessionLength(5400), "1.5 hours");
    assert.equal(formatSessionLength(48 * 3600), "2 days");
  });
});
