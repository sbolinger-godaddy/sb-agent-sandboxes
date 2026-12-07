import { connect, createServer, type Server } from "node:net";
import type {
  EgressAttachment,
  EgressAttachOptions,
  EgressGateway,
} from "@sb-agent-sandboxes/core";
import { afterEach, describe, expect, it } from "vitest";
import { openEgressLink } from "./egress.js";

/** Records attach/detach; with a token, runs a loopback "broker" that echoes what it receives. */
function fakeGateway() {
  const calls: Array<{ id: string; policy: string; options: EgressAttachOptions }> = [];
  const detached: string[] = [];
  let broker: Server | undefined;
  const received: Buffer[] = [];
  const gateway: EgressGateway = {
    caCertificatePem: "PEM",
    attach: async (id, policy, options): Promise<EgressAttachment> => {
      calls.push({ id, policy, options });
      if (!options.requireToken) return { host: options.host, port: options.port ?? 0 };
      broker = createServer((s) => s.on("data", (d: Buffer) => received.push(d)));
      await new Promise<void>((r) => broker?.listen(0, "127.0.0.1", r));
      const address = broker.address() as { port: number };
      return { host: "127.0.0.1", port: address.port, token: "t0k3n" };
    },
    detach: async (id) => {
      detached.push(id);
      await new Promise<void>((r) => (broker ? broker.close(() => r()) : r()));
    },
  };
  return { gateway, calls, detached, received };
}

describe("openEgressLink", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((c) => c()));
  });

  it("by default binds the broker itself on the host side of the /30, with no token", async () => {
    const fake = fakeGateway();
    const link = await openEgressLink({ gateway: fake.gateway }, "fc-1", "git", "198.18.0.1");
    expect(link.proxyUrl).toBe("http://198.18.0.1:3128");
    expect(fake.calls).toEqual([
      {
        id: "fc-1",
        policy: "git",
        options: { host: "198.18.0.1", port: 3128, requireToken: false },
      },
    ]);
    await link.close();
    expect(fake.detached).toEqual(["fc-1"]);
  });

  it("with requireToken, relays from the /30 address to a loopback listener, preamble first", async () => {
    const fake = fakeGateway();
    // 127.0.0.1 stands in for the tap address, which needs root to create.
    const link = await openEgressLink(
      { gateway: fake.gateway, requireToken: true },
      "fc-1",
      "git",
      "127.0.0.1",
    );
    cleanups.push(() => link.close());
    expect(fake.calls[0]?.options).toEqual({ host: "127.0.0.1", requireToken: true });
    const client = connect(3128, "127.0.0.1");
    await new Promise<void>((r) => client.once("connect", r));
    client.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n");
    await new Promise((r) => setTimeout(r, 100));
    client.destroy();
    expect(Buffer.concat(fake.received).toString()).toBe(
      "SB-EGRESS/1 t0k3n\nCONNECT example.com:443 HTTP/1.1\r\n\r\n",
    );
  });

  it("detaches again if the relay cannot listen", async () => {
    const fake = fakeGateway();
    await expect(
      openEgressLink({ gateway: fake.gateway, requireToken: true }, "fc-1", "git", "192.0.2.1"),
    ).rejects.toThrow();
    expect(fake.detached).toEqual(["fc-1"]);
  });
});
