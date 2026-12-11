import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAccountInitials } from "../src/utils/initials";

describe("account initials", () => {
  it("uses the first and last words, ignoring bracketed words and punctuation", () => {
    assert.equal(getAccountInitials("Org Admin (SSO)", "org-admin"), "OA");
    assert.equal(getAccountInitials("Production (old keys)", "prod-keys"), "PR");
    assert.equal(getAccountInitials("Dev - eu-west-1", "dev"), "DE");
    assert.equal(getAccountInitials("Acme, Inc.", "acme"), "AI");
    assert.equal(getAccountInitials("staging", "staging"), "ST");
  });

  it("falls back to the profile name and never returns punctuation", () => {
    assert.equal(getAccountInitials("", "dev-account"), "DE");
    assert.equal(getAccountInitials("(SSO)", "x"), "SS");
    assert.equal(getAccountInitials("!!", "x"), "?");
    assert.equal(getAccountInitials("", ""), "?");
  });
});
