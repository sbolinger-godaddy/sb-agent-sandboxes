import { describe, expect, it } from "vitest";
import {
  channelOf,
  GuestMessageSchema,
  HostMessageSchema,
  PROTOCOL_VERSION,
  withVersion,
} from "./messages.js";

describe("message schemas", () => {
  it("accepts a valid exec.start", () => {
    const parsed = HostMessageSchema.parse({
      v: PROTOCOL_VERSION,
      type: "exec.start",
      id: "1",
      argv: ["echo", "hi"],
    });
    expect(parsed.type).toBe("exec.start");
  });

  it("rejects a message with the wrong protocol version", () => {
    const result = HostMessageSchema.safeParse({ v: 999, type: "lifecycle.heartbeat", seq: 1 });
    expect(result.success).toBe(false);
  });

  it("rejects host-only messages arriving from the guest", () => {
    const result = GuestMessageSchema.safeParse({
      v: PROTOCOL_VERSION,
      type: "exec.start",
      id: "1",
      argv: ["sh"],
    });
    expect(result.success).toBe(false);
  });

  it("rejects an exec.start with an empty argv", () => {
    const result = HostMessageSchema.safeParse({
      v: PROTOCOL_VERSION,
      type: "exec.start",
      id: "1",
      argv: [],
    });
    expect(result.success).toBe(false);
  });

  it("defines the reserved stream channel", () => {
    const parsed = HostMessageSchema.parse({
      v: PROTOCOL_VERSION,
      type: "stream.open",
      id: "s1",
      target: { kind: "tcp", port: 3000 },
    });
    expect(channelOf(parsed.type)).toBe("stream");
  });

  it("maps message types to channels", () => {
    expect(channelOf("lifecycle.ready")).toBe("lifecycle");
    expect(channelOf("exec.output")).toBe("exec");
    expect(channelOf("fs.read.result")).toBe("fs");
    expect(channelOf("error")).toBeUndefined();
    expect(channelOf("bogus.kind")).toBeUndefined();
  });

  it("withVersion stamps the current protocol version", () => {
    expect(withVersion({ type: "lifecycle.heartbeat", seq: 3 })).toEqual({
      v: PROTOCOL_VERSION,
      type: "lifecycle.heartbeat",
      seq: 3,
    });
  });
});
