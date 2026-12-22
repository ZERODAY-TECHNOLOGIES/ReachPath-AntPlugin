import { describe, expect, it } from "vitest";
import { redact } from "../../src/redact.ts";

// Built from pieces so that no scanner mistakes this file for a leak.
const samples: Array<[string, string]> = [
  ["ReachPath computer key", "rpc_" + "A".repeat(43)],
  ["Anthropic", "sk-" + "ant-api03-" + "b".repeat(40)],
  ["generic sk", "sk-" + "proj-" + "c1".repeat(20)],
  ["GitHub classic", "gh" + "p_" + "d".repeat(36)],
  ["GitHub fine grained", "github" + "_pat_" + "e1".repeat(30)],
  ["GitLab", "gl" + "pat-" + "f".repeat(20)],
  ["AWS access key id", "AK" + "IA" + "ABCDEFGHIJKLMNOP"],
  ["Google", "AI" + "za" + "g".repeat(35)],
  ["Slack", "xo" + "xb-" + "1234567890-abcdefghij"],
  ["Stripe", "sk" + "_live_" + "h".repeat(24)],
  ["npm", "np" + "m_" + "i".repeat(36)],
  ["Azure DevOps", "j".repeat(74) + "AZ" + "DO" + "k123"],
  ["JWT", "ey" + "JhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjM0NTYifQ." + "m".repeat(30)],
  ["PEM", "-----BEGIN RSA " + "PRIVATE KEY-----\nAAAA\nBBBB\n-----END RSA " + "PRIVATE KEY-----"],
];

describe("redact", () => {
  it.each(samples)("masks a key of type %s", (_name, secret) => {
    const out = redact(`before ${secret} after`);
    expect(out).toBe("before [redacted] after");
  });

  it("masks only the value of bearer headers and account keys", () => {
    expect(redact("Authorization: Bearer " + "n".repeat(30))).toBe("Authorization: Bearer [redacted]");
    expect(redact("AccountKey=" + "o".repeat(40) + "==;Endpoint=x")).toBe("AccountKey=[redacted];Endpoint=x");
  });

  it("masks an unfinished private key block to the end of the text", () => {
    expect(redact("x -----BEGIN " + "PRIVATE KEY-----\nAAAA")).toBe("x [redacted]");
  });

  it("leaves ordinary text alone", () => {
    const text = "The task-list is in src/sk-form.ts, see commit 12db1f2 and the risk-assessment-for-the-new-release-process.";
    expect(redact(text)).toBe(text);
  });

  it("masks exact values it is given, whatever their shape", () => {
    expect(redact("a hunter2-long b", ["hunter2-long"])).toBe("a [redacted] b");
  });

  it("masks a ReachPath key glued to other text", () => {
    const key = "rpc_" + "A".repeat(43);
    for (const before of ["x_", "x", "7", "KEY_", "-"]) expect(redact(before + key)).toBe(`${before}[redacted]`);
  });

  it("masks other keys after an underscore", () => {
    expect(redact("token_" + "gh" + "p_" + "d".repeat(36))).toBe("token_[redacted]");
    expect(redact("key_sk-" + "ant-api03-" + "b".repeat(40))).toBe("key_[redacted]");
  });

  it.each(["sk-", "eyJaaaaaaaa-", "eyJaaaaaaaa.", "-----BEGIN ", "-----BEGIN PRIVATE KEY-----END ", "A", "rpc_", "Bearer ", "AccountKey=", "xoxb-", "a.", "0"])(
    "stays fast on a long answer made of %j",
    (part) => {
      const text = part.repeat(Math.ceil(100_000 / part.length)).slice(0, 100_000);
      const started = performance.now();
      redact(text);
      expect(performance.now() - started).toBeLessThan(500);
    },
  );
});
