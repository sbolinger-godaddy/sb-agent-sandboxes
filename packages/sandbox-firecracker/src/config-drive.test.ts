import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestProxyEnv } from "@sb-agent-sandboxes/core";
import { afterEach, describe, expect, it } from "vitest";
import { configDriveFiles, envFile, tarArchive } from "./config-drive.js";

describe("config drive", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("writes the proxy environment and the CA, readable by the system tar", async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-fc-drive-"));
    const env = guestProxyEnv("http://198.18.0.1:3128");
    const ca = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
    const archive = tarArchive(configDriveFiles({ env, caCertificatePem: ca }));
    // A whole number of 512-byte sectors and of 10 KiB tar records.
    expect(archive.length % 10_240).toBe(0);
    const path = join(dir, "config.tar");
    await writeFile(path, archive);
    execFileSync("tar", ["-xf", path, "-C", dir]);
    expect(await readFile(join(dir, "ca.pem"), "utf8")).toBe(ca);
    const lines = (await readFile(join(dir, "env"), "utf8")).trim().split("\n");
    expect(Object.fromEntries(lines.map((l) => l.split(/=(.*)/s).slice(0, 2)))).toEqual(env);
  });

  it("is byte-for-byte reproducible", () => {
    const files = configDriveFiles({ env: { A: "1" } });
    expect(tarArchive(files).equals(tarArchive(files))).toBe(true);
  });

  it("has no CA file without egress", () => {
    expect(configDriveFiles({ env: {} }).map((f) => f.name)).toEqual(["env"]);
  });

  it("refuses keys and values that would need shell quoting", () => {
    expect(envFile({ A: "1", B_2: "http://x:1" })).toBe("A=1\nB_2=http://x:1\n");
    expect(() => envFile({ "A B": "1" })).toThrow(/key/);
    expect(() => envFile({ A: "$(reboot)" })).toThrow(/quoting/);
    expect(() => envFile({ A: "x\ny" })).toThrow(/quoting/);
  });

  it("refuses file names that are not plain", () => {
    expect(() => tarArchive([{ name: "../etc/passwd", data: "" }])).toThrow();
  });
});
