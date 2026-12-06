import { duplexPair } from "node:stream";
import { describe, expect, it } from "vitest";
import { encodeFrame } from "./codec.js";
import { FramedConnection } from "./connection.js";
import {
  type GuestMessage,
  GuestMessageSchema,
  type HostMessage,
  HostMessageSchema,
  PROTOCOL_VERSION,
} from "./messages.js";

describe("FramedConnection", () => {
  it("delivers validated messages to the peer", async () => {
    const [a, b] = duplexPair();
    const received: HostMessage[] = [];
    new FramedConnection(b, { schema: HostMessageSchema, onMessage: (m) => received.push(m) });
    const sender = new FramedConnection<GuestMessage, HostMessage>(a, {
      schema: GuestMessageSchema,
      onMessage: () => {},
    });
    sender.send({ v: PROTOCOL_VERSION, type: "lifecycle.heartbeat", seq: 7 });
    await new Promise((r) => setImmediate(r));
    expect(received).toEqual([{ v: PROTOCOL_VERSION, type: "lifecycle.heartbeat", seq: 7 }]);
  });

  it("destroys the connection on a message that fails validation", async () => {
    const [a, b] = duplexPair();
    const conn = new FramedConnection(b, { schema: GuestMessageSchema, onMessage: () => {} });
    let closeError: Error | undefined;
    b.once("error", (e) => {
      closeError = e;
    });
    a.write(encodeFrame({ v: PROTOCOL_VERSION, type: "exec.start", id: "x", argv: ["sh"] }));
    await conn.closed;
    expect(conn.isOpen).toBe(false);
    expect(closeError?.message).toMatch(/invalid message/);
  });

  it("destroys the connection on a framing error", async () => {
    const [a, b] = duplexPair();
    const conn = new FramedConnection(b, {
      schema: GuestMessageSchema,
      onMessage: () => {},
      maxFrameBytes: 8,
    });
    b.on("error", () => {});
    a.write(encodeFrame({ much: "too long for the limit" }));
    await conn.closed;
    expect(conn.isOpen).toBe(false);
  });

  it("drops sends after close", async () => {
    const [, b] = duplexPair();
    const conn = new FramedConnection<GuestMessage, HostMessage>(b, {
      schema: GuestMessageSchema,
      onMessage: () => {},
    });
    conn.destroy();
    await conn.closed;
    expect(conn.send({ v: PROTOCOL_VERSION, type: "lifecycle.heartbeat", seq: 1 })).toBe(false);
  });
});
