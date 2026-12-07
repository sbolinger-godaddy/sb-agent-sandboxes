/**
 * Egress for Firecracker sandboxes: the broker listener a VM reaches over
 * its tap.
 *
 * Default (`requireToken: false`): the broker listens directly on the host
 * side of the VM's /30 (`<hostIp>:3128`). The address identifies the
 * sandbox, and the firewall in `network.ts` makes it the only address the
 * VM can reach, so no token is needed and none exists. The guest cannot
 * hold a token anyway: anything it is given, the agent can read.
 *
 * Optional (`requireToken: true`): belt and braces. The broker listens on
 * host loopback and requires its preamble; a small in-process relay on
 * `<hostIp>:3128` prefixes each connection with the token. The token lives
 * only in this process. Like the Docker relay, it parses nothing the guest
 * sends.
 */
import { createServer, connect as dial, type Server, type Socket } from "node:net";
import { type EgressGateway, egressPreamble } from "@sb-agent-sandboxes/core";
import { EGRESS_PORT } from "./network.js";

export interface FirecrackerEgressOptions {
  /** The broker. Its CA certificate is installed in each guest. */
  gateway: EgressGateway;
  /** Also require the broker's relay token (see above). Default false. */
  requireToken?: boolean;
}

/** One sandbox's open path to the broker. */
export interface EgressLink {
  /** What the guest sets as its proxy: `http://<hostIp>:3128`. */
  proxyUrl: string;
  close(): Promise<void>;
}

/** Attaches `sandboxId` to the broker and makes it reachable at `<hostIp>:3128`. */
export async function openEgressLink(
  options: FirecrackerEgressOptions,
  sandboxId: string,
  policy: string,
  hostIp: string,
): Promise<EgressLink> {
  const { gateway } = options;
  const proxyUrl = `http://${hostIp}:${EGRESS_PORT}`;
  if (!options.requireToken) {
    await gateway.attach(sandboxId, policy, {
      host: hostIp,
      port: EGRESS_PORT,
      requireToken: false,
    });
    return { proxyUrl, close: () => gateway.detach(sandboxId) };
  }
  const attachment = await gateway.attach(sandboxId, policy, {
    host: "127.0.0.1",
    requireToken: true,
  });
  if (!attachment.token) throw new Error("the egress broker did not issue a relay token");
  let relay: Server;
  try {
    relay = await startTokenRelay(
      hostIp,
      EGRESS_PORT,
      attachment.host,
      attachment.port,
      attachment.token,
    );
  } catch (error) {
    await gateway.detach(sandboxId);
    throw error;
  }
  return {
    proxyUrl,
    close: async () => {
      await new Promise<void>((resolve) => relay.close(() => resolve()));
      await gateway.detach(sandboxId);
    },
  };
}

/** Forwards each connection on `listenHost:listenPort` to the broker, preamble first. */
export function startTokenRelay(
  listenHost: string,
  listenPort: number,
  brokerHost: string,
  brokerPort: number,
  token: string,
): Promise<Server> {
  const preamble = egressPreamble(token);
  const sockets = new Set<Socket>();
  const server = createServer((guest) => {
    const upstream = dial(brokerPort, brokerHost);
    for (const s of [guest, upstream]) {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
      s.on("error", () => {
        guest.destroy();
        upstream.destroy();
      });
    }
    upstream.once("connect", () => {
      upstream.write(preamble);
      guest.pipe(upstream);
      upstream.pipe(guest);
    });
  });
  const close = server.close.bind(server);
  server.close = (callback) => {
    for (const s of sockets) s.destroy();
    return close(callback);
  };
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: listenHost, port: listenPort, exclusive: true }, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
