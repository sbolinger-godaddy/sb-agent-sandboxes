import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadStandaloneConfig } from "./config.js";
import { main, serve } from "./main.js";
import { rawExchange } from "./test-client.js";

describe("sb-egress", () => {
  let dir: string;
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) }, out, err };
  };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-egress-cli-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("prints the CA certificate", async () => {
    const { io: cli, out } = io();
    expect(await main(["ca", "--state-dir", join(dir, "s")], cli)).toBe(0);
    expect(out.join("")).toMatch(/^-----BEGIN CERTIFICATE-----/);
    expect(out.join("")).not.toContain("PRIVATE KEY");
  });

  it("rejects an invalid config naming the field", async () => {
    await writeFile(join(dir, "c.json"), JSON.stringify({ stateDir: "s", policies: [] }));
    const { io: cli, err } = io();
    expect(await main(["--config", join(dir, "c.json")], cli)).toBe(1);
    expect(err.join("")).toMatch(/policies/);
  });

  it("serves the configured sandboxes and writes the audit file", async () => {
    await writeFile(
      join(dir, "c.json"),
      JSON.stringify({
        stateDir: "./state",
        audit: { stderr: false },
        policies: [{ name: "none", rules: [] }],
        sandboxes: [{ id: "sb-a", policy: "none", host: "127.0.0.1", port: 0 }],
      }),
    );
    const config = await loadStandaloneConfig(join(dir, "c.json"));
    expect(config.stateDir).toBe(join(dir, "state"));
    const { io: cli, err } = io();
    const broker = await serve(config, cli);
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(err.join(""))?.[1]);
    const reply = await rawExchange(
      { host: "127.0.0.1", port },
      "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n",
    );
    expect(reply.status).toBe(403);
    await broker.close();
    const lines = (await readFile(join(dir, "state", "egress-audit.jsonl"), "utf8"))
      .trim()
      .split("\n");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      sandboxId: "sb-a",
      host: "example.com",
      decision: "deny",
      injected: false,
    });
  });
});
