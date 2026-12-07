import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { describe, expect, it } from "vitest";
import { redactHeaders, SecretScrubber, secretNeedles, zeroNeedles } from "./scrubber.js";

const secret = new TextEncoder().encode("tok_123456");
const rendered = "Bearer tok_123456";

describe("SecretScrubber", () => {
  it.each([1, 2, 3, 7, 1000])("redacts needles split across %i-byte chunks", async (size) => {
    const input = `before ${rendered} middle ${Buffer.from("tok_123456").toString("base64")} tok_123456 end`;
    const chunks: Buffer[] = [];
    for (let i = 0; i < input.length; i += size) chunks.push(Buffer.from(input.slice(i, i + size)));
    const scrubber = new SecretScrubber(secretNeedles(secret, rendered));
    const out = await text(Readable.from(chunks).pipe(scrubber));
    expect(out).toHaveLength(input.length);
    expect(out).not.toContain("tok_123456");
    expect(out).not.toContain(Buffer.from("tok_123456").toString("base64"));
    expect(out.startsWith("before ")).toBe(true);
    expect(out.endsWith(" end")).toBe(true);
    expect(scrubber.found).toBe(true);
  });

  it("passes through untouched data", async () => {
    const scrubber = new SecretScrubber(secretNeedles(secret, rendered));
    expect(await text(Readable.from([Buffer.from("nothing to see")]).pipe(scrubber))).toBe(
      "nothing to see",
    );
    expect(scrubber.found).toBe(false);
  });
});

describe("redactHeaders", () => {
  it("redacts values, not names", () => {
    const raw = ["X-Echo", rendered, "X-Other", "fine"];
    expect(redactHeaders(raw, secretNeedles(secret, rendered))).toBe(true);
    expect(raw[1]).toBe("*".repeat(rendered.length));
    expect(raw[3]).toBe("fine");
  });
});

describe("zeroNeedles", () => {
  it("overwrites the needle buffers", () => {
    const needles = secretNeedles(secret, rendered);
    zeroNeedles(needles);
    expect(needles.every((n) => n.every((b) => b === 0))).toBe(true);
  });
});
