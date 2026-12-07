// Egress relay: runs in a small trusted container next to each sandbox.
//
// It is the sandbox's only network peer. It listens on the sandbox network
// only (the interface inside SB_EGRESS_LISTEN_SUBNET), and relays every
// connection byte-for-byte to the egress broker, after first sending the
// broker the `SB-EGRESS/1 <token>` preamble that attributes the connection
// to this sandbox. It parses nothing the sandbox sends and dials nothing
// but the broker. The token never reaches the sandbox.
//
// Plain JavaScript with no dependencies so it runs in any image with Node 22.
import { BlockList, connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";

const {
  SB_EGRESS_TARGET_HOST: targetHost,
  SB_EGRESS_TARGET_PORT: targetPort,
  SB_EGRESS_TOKEN: token,
  SB_EGRESS_LISTEN_SUBNET: subnet,
  SB_EGRESS_LISTEN_PORT: listenPort = "3128",
} = process.env;

if (!targetHost || !targetPort || !token || !subnet) {
  process.stderr.write("sb-egress-relay: missing configuration\n");
  process.exit(2);
}

const [network, prefix] = subnet.split("/");
const inSubnet = new BlockList();
inSubnet.addSubnet(network, Number(prefix), "ipv4");

/** The address on the sandbox network, waiting briefly for the interface to appear. */
async function listenAddress() {
  for (let attempt = 0; attempt < 100; attempt++) {
    for (const list of Object.values(networkInterfaces())) {
      for (const i of list ?? []) {
        if (i.family === "IPv4" && inSubnet.check(i.address, "ipv4")) return i.address;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no interface in ${subnet}`);
}

const preamble = Buffer.from(`SB-EGRESS/1 ${token}\n`, "latin1");
const address = await listenAddress();

createServer((client) => {
  client.pause();
  const upstream = connect(Number(targetPort), targetHost, () => {
    upstream.write(preamble);
    client.pipe(upstream);
    upstream.pipe(client);
    client.resume();
  });
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", close);
  upstream.on("error", close);
  client.on("close", close);
  upstream.on("close", close);
}).listen(Number(listenPort), address, () => {
  process.stderr.write(`sb-egress-relay: listening on ${address}:${listenPort}\n`);
});

for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => process.exit(0));
