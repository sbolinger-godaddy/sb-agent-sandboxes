import { describe, expect, it } from "vitest";
import { hostHeaderMatches, parseAbsoluteHttpTarget, parseAuthority } from "./targets.js";

describe("parseAuthority", () => {
  it.each([
    ["example.com:443", { host: "example.com", port: 443 }],
    ["EXAMPLE.com.:8443", { host: "example.com", port: 8443 }],
    ["[::1]:443", { host: "::1", port: 443 }],
    ["192.0.2.1:80", { host: "192.0.2.1", port: 80 }],
  ])("parses %s", (raw, expected) => {
    expect(parseAuthority(raw)).toEqual(expected);
  });

  it.each([
    "example.com",
    "user@example.com:443",
    "example.com:0",
    "example.com:65536",
    "exa mple.com:443",
    "example.com:443/x",
    "::1:443",
    "",
  ])("rejects %j", (raw) => {
    expect(parseAuthority(raw)).toBeUndefined();
  });
});

describe("parseAbsoluteHttpTarget", () => {
  it("splits host, port and the verbatim path", () => {
    expect(parseAbsoluteHttpTarget("http://a.test/x/../y?q=1")).toEqual({
      host: "a.test",
      port: 80,
      path: "/x/../y?q=1",
    });
    expect(parseAbsoluteHttpTarget("http://a.test:8080")).toEqual({
      host: "a.test",
      port: 8080,
      path: "/",
    });
  });

  it.each(["/relative", "https://a.test/", "http://u:p@a.test/", "http:///x"])(
    "rejects %j",
    (target) => {
      expect(parseAbsoluteHttpTarget(target)).toBeUndefined();
    },
  );
});

describe("hostHeaderMatches", () => {
  const tunnel = { host: "git.example.test", port: 443 };
  it("accepts the tunnel's host with or without the default port", () => {
    expect(hostHeaderMatches("git.example.test", tunnel)).toBe(true);
    expect(hostHeaderMatches("GIT.example.test:443", tunnel)).toBe(true);
  });
  it("rejects anything else", () => {
    expect(hostHeaderMatches(undefined, tunnel)).toBe(false);
    expect(hostHeaderMatches("git.example.test:8443", tunnel)).toBe(false);
    expect(hostHeaderMatches("other.example.test", tunnel)).toBe(false);
  });
});
