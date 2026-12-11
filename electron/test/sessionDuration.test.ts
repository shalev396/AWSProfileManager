import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkSigninSessionDuration,
  DEFAULT_SIGNIN_SESSION_SECONDS,
  FAILED_CHECK_RETRY_MS,
  isCheckCurrent,
  parseSessionDurationCheck,
  principalFromArn,
  readMaxSigninSessionDuration,
  type SessionDurationLookup,
} from "../src/main/aws/loginSession";
import {
  buildGetLoginProfileArgs,
  buildGetRoleArgs,
  defaultAwsCandidates,
} from "../src/main/aws/awsCli";
import { formatSessionLength } from "../src/shared/reauth";

const NOW = Date.parse("2026-12-11T20:00:00Z");
const SIGNED_IN = "2026-12-11T18:00:00.000Z";

function lookup(
  over: Partial<SessionDurationLookup> & { arn?: string },
): SessionDurationLookup & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getCallerIdentity: async (p) => {
      calls.push(`sts:${p}`);
      return { arn: over.arn ?? "arn:aws:iam::123456789012:user/alice" };
    },
    getOwnLoginProfile:
      over.getOwnLoginProfile ??
      (async () => ({ LoginProfile: { UserName: "alice" } })),
    getRole: over.getRole ?? (async () => ({ Role: { RoleName: "dev" } })),
  };
}

describe("principalFromArn", () => {
  it("recognises users, assumed roles and root", () => {
    assert.deepEqual(principalFromArn("arn:aws:iam::123456789012:user/alice"), {
      kind: "user",
    });
    assert.deepEqual(
      principalFromArn("arn:aws:iam::123456789012:user/team/alice"),
      { kind: "user" },
    );
    assert.deepEqual(
      principalFromArn(
        "arn:aws:sts::123456789012:assumed-role/Dev-Role/alice@x.com",
      ),
      {
        kind: "role",
        roleName: "Dev-Role",
      },
    );
    assert.deepEqual(principalFromArn("arn:aws:iam::123456789012:root"), {
      kind: "root",
    });
    assert.deepEqual(
      principalFromArn("arn:aws-us-gov:iam::123456789012:user/bob"),
      { kind: "user" },
    );
    assert.deepEqual(principalFromArn("nonsense"), { kind: "other" });
  });
});

describe("readMaxSigninSessionDuration", () => {
  it("reads the value, reports unset, rejects out-of-range", () => {
    assert.equal(
      readMaxSigninSessionDuration(
        { LoginProfile: { MaxSigninSessionDuration: 86400 } },
        "LoginProfile",
      ),
      86400,
    );
    assert.equal(
      readMaxSigninSessionDuration(
        { LoginProfile: { UserName: "a" } },
        "LoginProfile",
      ),
      undefined,
    );
    assert.equal(
      readMaxSigninSessionDuration(
        { Role: { MaxSigninSessionDuration: 60 } },
        "Role",
      ),
      null,
    );
    assert.equal(
      readMaxSigninSessionDuration(
        { Role: { MaxSigninSessionDuration: 7776001 } },
        "Role",
      ),
      null,
    );
    assert.equal(readMaxSigninSessionDuration({}, "Role"), null);
    assert.equal(readMaxSigninSessionDuration("x", "Role"), null);
  });
});

describe("checkSigninSessionDuration", () => {
  it("IAM user with a custom length: verified, exact length", async () => {
    const cli = lookup({
      getOwnLoginProfile: async () => ({
        LoginProfile: { MaxSigninSessionDuration: 30 * 86400 },
      }),
    });
    const c = await checkSigninSessionDuration(cli, "dev", SIGNED_IN, NOW);
    assert.equal(c.verified, true);
    assert.equal(c.durationSeconds, 30 * 86400);
    assert.equal(c.signedInAt, SIGNED_IN);
    assert.match(c.detail, /30 days/);
  });

  it("IAM user with no custom length: verified 12 hours", async () => {
    const c = await checkSigninSessionDuration(
      lookup({}),
      "dev",
      SIGNED_IN,
      NOW,
    );
    assert.equal(c.verified, true);
    assert.equal(c.durationSeconds, DEFAULT_SIGNIN_SESSION_SECONDS);
    assert.match(c.detail, /default of 12 hours/);
  });

  it("assumed role: reads the role by name", async () => {
    let asked = "";
    const cli = lookup({
      arn: "arn:aws:sts::123456789012:assumed-role/Dev-Role/alice",
      getRole: async (_p, name) => {
        asked = name;
        return { Role: { MaxSigninSessionDuration: 4 * 3600 } };
      },
    });
    const c = await checkSigninSessionDuration(cli, "dev", SIGNED_IN, NOW);
    assert.equal(asked, "Dev-Role");
    assert.equal(c.verified, true);
    assert.equal(c.durationSeconds, 4 * 3600);
  });

  it("access denied: 12 hours, unverified, with a readable reason", async () => {
    const cli = lookup({
      getOwnLoginProfile: async () => {
        throw new Error(
          "An error occurred (AccessDenied) when calling the GetLoginProfile operation: ...",
        );
      },
    });
    const c = await checkSigninSessionDuration(cli, "dev", SIGNED_IN, NOW);
    assert.equal(c.verified, false);
    assert.equal(c.durationSeconds, DEFAULT_SIGNIN_SESSION_SECONDS);
    assert.match(
      c.detail,
      /Couldn't verify .*not allowed to read it.*12 hours/,
    );
  });

  it("never throws, even when the identity call fails", async () => {
    const cli = lookup({});
    cli.getCallerIdentity = async () => {
      throw new Error("Could not connect to the endpoint URL");
    };
    const c = await checkSigninSessionDuration(cli, "dev", SIGNED_IN, NOW);
    assert.equal(c.verified, false);
    assert.match(c.detail, /Could not connect/);
  });

  it("root user: unverified default", async () => {
    const c = await checkSigninSessionDuration(
      lookup({ arn: "arn:aws:iam::123456789012:root" }),
      "dev",
      SIGNED_IN,
      NOW,
    );
    assert.equal(c.verified, false);
    assert.equal(c.durationSeconds, DEFAULT_SIGNIN_SESSION_SECONDS);
  });
});

describe("isCheckCurrent / parseSessionDurationCheck", () => {
  const base = {
    signedInAt: SIGNED_IN,
    durationSeconds: 43200,
    checkedAt: new Date(NOW).toISOString(),
    detail: "x",
  };
  it("a verified check stays valid for its sign-in only", () => {
    const c = { ...base, verified: true };
    assert.equal(isCheckCurrent(c, SIGNED_IN, NOW + 10 * 86400_000), true);
    assert.equal(isCheckCurrent(c, "2026-12-12T08:00:00.000Z", NOW), false);
    assert.equal(isCheckCurrent(null, SIGNED_IN, NOW), false);
  });
  it("a failed check is retried after 30 minutes", () => {
    const c = { ...base, verified: false };
    assert.equal(
      isCheckCurrent(c, SIGNED_IN, NOW + FAILED_CHECK_RETRY_MS - 1),
      true,
    );
    assert.equal(
      isCheckCurrent(c, SIGNED_IN, NOW + FAILED_CHECK_RETRY_MS + 1),
      false,
    );
  });
  it("round-trips and rejects bad data", () => {
    const c = { ...base, verified: true };
    assert.deepEqual(parseSessionDurationCheck(JSON.stringify(c)), c);
    assert.equal(parseSessionDurationCheck('{"signedInAt":1}'), null);
    assert.equal(
      parseSessionDurationCheck(JSON.stringify({ ...c, durationSeconds: 5 })),
      null,
    );
    assert.equal(parseSessionDurationCheck("not json"), null);
    assert.equal(parseSessionDurationCheck(null), null);
  });
});

describe("IAM lookup commands", () => {
  it("build argument arrays and validate names", () => {
    assert.deepEqual(buildGetLoginProfileArgs("dev"), [
      "iam",
      "get-login-profile",
      "--profile",
      "dev",
      "--output",
      "json",
      "--no-cli-pager",
    ]);
    assert.deepEqual(buildGetRoleArgs("dev", "Dev-Role")[3], "Dev-Role");
    assert.throws(() => buildGetRoleArgs("dev", "bad role;rm"));
    assert.throws(() => buildGetLoginProfileArgs("--bad"));
  });
});

describe("formatSessionLength", () => {
  it("reads naturally", () => {
    assert.equal(formatSessionLength(43200), "12 hours");
    assert.equal(formatSessionLength(3600), "1 hour");
    assert.equal(formatSessionLength(86400 * 90), "90 days");
    assert.equal(formatSessionLength(36 * 3600), "36 hours");
  });
});

describe("defaultAwsCandidates on Windows", () => {
  it("includes the per-user install under LOCALAPPDATA", () => {
    const c = defaultAwsCandidates("win32", {
      ProgramFiles: "C:\\Program Files",
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
    });
    assert.ok(
      c.includes(
        "C:\\Users\\u\\AppData\\Local\\Programs\\Amazon\\AWSCLIV2\\aws.exe",
      ),
    );
    assert.equal(c[c.length - 1], "aws");
  });
});
