/**
 * Test helpers (`@sb-agent-sandboxes/protocol/testing`). Not for production
 * use: messages are buffered without bound.
 */
import type { Duplex } from "node:stream";
import { FramedConnection } from "./connection.js";
import {
  type GuestMessage,
  GuestMessageSchema,
  type HostMessage,
  PROTOCOL_VERSION,
  type Unversioned,
} from "./messages.js";

/** Minimal host-side client for tests: records every message, awaits by predicate. */
export class TestHost {
  readonly received: GuestMessage[] = [];
  readonly conn: FramedConnection<GuestMessage, HostMessage>;
  private waiters: Array<() => void> = [];

  constructor(stream: Duplex) {
    this.conn = new FramedConnection(stream, {
      schema: GuestMessageSchema,
      onMessage: (m) => {
        this.received.push(m);
        for (const w of this.waiters.splice(0)) w();
      },
    });
  }

  send(message: Unversioned<HostMessage>): void {
    this.conn.send({ v: PROTOCOL_VERSION, ...message } as HostMessage);
  }

  async waitFor<T extends GuestMessage>(
    predicate: (m: GuestMessage) => m is T,
    timeoutMs?: number,
  ): Promise<T>;
  async waitFor(predicate: (m: GuestMessage) => boolean, timeoutMs?: number): Promise<GuestMessage>;
  async waitFor(predicate: (m: GuestMessage) => boolean, timeoutMs = 5000): Promise<GuestMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.received.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) throw new Error("timed out waiting for message");
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }

  /** Concatenated output for an exec id. */
  output(id: string, stream: "stdout" | "stderr"): string {
    return this.received
      .filter((m) => m.type === "exec.output" && m.id === id && m.stream === stream)
      .map((m) => Buffer.from((m as { data: string }).data, "base64").toString("utf8"))
      .join("");
  }
}

export const isType =
  <K extends GuestMessage["type"]>(type: K, id?: string) =>
  (m: GuestMessage): m is Extract<GuestMessage, { type: K }> =>
    m.type === type && (id === undefined || ("id" in m && m.id === id));
