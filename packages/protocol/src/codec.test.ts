import { describe, expect, it } from "vitest";
import { encodeFrame, FrameDecoder, FrameError } from "./codec.js";

const messages = [
  { v: 1, type: "lifecycle.heartbeat", seq: 0 },
  { v: 1, type: "exec.start", id: "a", argv: ["echo", "héllo wörld ✓"] },
  { nested: { list: [1, 2, 3], empty: "" } },
];

describe("frame codec", () => {
  it("round-trips a single frame", () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(encodeFrame(messages[0]))).toEqual([messages[0]]);
    expect(decoder.pendingBytes).toBe(0);
  });

  it("decodes several frames concatenated into one chunk", () => {
    const decoder = new FrameDecoder();
    const chunk = Buffer.concat(messages.map((m) => encodeFrame(m)));
    expect(decoder.push(chunk)).toEqual(messages);
  });

  it("decodes frames delivered one byte at a time", () => {
    const decoder = new FrameDecoder();
    const bytes = Buffer.concat(messages.map((m) => encodeFrame(m)));
    const out: unknown[] = [];
    for (const byte of bytes) out.push(...decoder.push(Uint8Array.of(byte)));
    expect(out).toEqual(messages);
    expect(decoder.pendingBytes).toBe(0);
  });

  it("decodes at every possible split point, including inside the header", () => {
    const bytes = Buffer.concat(messages.map((m) => encodeFrame(m)));
    for (let split = 0; split <= bytes.length; split++) {
      const decoder = new FrameDecoder();
      const out = [
        ...decoder.push(bytes.subarray(0, split)),
        ...decoder.push(bytes.subarray(split)),
      ];
      expect(out).toEqual(messages);
    }
  });

  it("holds a partial frame until the rest arrives", () => {
    const decoder = new FrameDecoder();
    const frame = encodeFrame(messages[1]);
    expect(decoder.push(frame.subarray(0, frame.length - 1))).toEqual([]);
    expect(decoder.pendingBytes).toBe(frame.length - 1);
    expect(decoder.push(frame.subarray(frame.length - 1))).toEqual([messages[1]]);
  });

  it("does not depend on the caller keeping input buffers unchanged", () => {
    const decoder = new FrameDecoder();
    const frame = encodeFrame(messages[1]);
    const part = Buffer.from(frame.subarray(0, 10));
    decoder.push(part);
    part.fill(0);
    expect(decoder.push(frame.subarray(10))).toEqual([messages[1]]);
  });

  it("rejects an oversized frame from its header alone", () => {
    const decoder = new FrameDecoder(16);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(17, 0);
    expect(() => decoder.push(header)).toThrow(FrameError);
  });

  it("refuses to encode an oversized frame", () => {
    expect(() => encodeFrame({ data: "x".repeat(100) }, 16)).toThrow(FrameError);
  });

  it("rejects a payload that is not JSON", () => {
    const payload = Buffer.from("{not json", "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length, 0);
    expect(() => new FrameDecoder().push(Buffer.concat([header, payload]))).toThrow(FrameError);
  });

  it("handles an empty JSON string payload", () => {
    expect(new FrameDecoder().push(encodeFrame(""))).toEqual([""]);
  });
});
