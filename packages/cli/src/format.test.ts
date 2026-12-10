import { ApiClient } from "@sb-agent-sandboxes/client";
import { describe, expect, it } from "vitest";
import { formatEvent, sanitize } from "./format.js";

describe("formatEvent", () => {
  it("strips terminal control sequences from untrusted text", () => {
    expect(sanitize("ok\u001b]0;pwned\u0007\u001b[2Jdone\n\tx")).toBe("ok]0;pwned[2Jdone\n\tx");
    const out = formatEvent({
      type: "tool.output",
      sessionId: "1",
      callId: "c",
      text: "\u001b[31mred",
    });
    expect(out).toBe("[31mred");
  });

  it("tells the operator how to answer a question", () => {
    expect(formatEvent({ type: "question", sessionId: "7", question: "Which branch?" })).toContain(
      'sb answer 7 "..."',
    );
  });
});

describe("ApiClient", () => {
  it("refuses to send the token anywhere but loopback", () => {
    expect(() => new ApiClient("http://example.com:7878", "t")).toThrow(/non-loopback/);
    expect(() => new ApiClient("http://127.0.0.1:7878", "t")).not.toThrow();
  });
});
