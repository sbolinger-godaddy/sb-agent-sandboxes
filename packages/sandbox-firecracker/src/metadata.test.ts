import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readMetadata, type SandboxMetadata, writeMetadata } from "./metadata.js";

describe("sandbox metadata", () => {
  let dir: string;
  let path: string;
  const metadata: SandboxMetadata = {
    version: 1,
    id: "fc-0123456789ab",
    profile: "base",
    slot: 4,
    state: "running",
    pid: 4242,
    createdAt: "2026-12-07T00:00:00.000Z",
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-fc-meta-"));
    path = join(dir, "sandbox.json");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("round-trips through a 0600 file", async () => {
    await writeMetadata(path, metadata);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readMetadata(path)).toEqual(metadata);
  });

  it("returns undefined for a missing or foreign file", async () => {
    expect(await readMetadata(path)).toBeUndefined();
    await writeFile(path, "not json");
    expect(await readMetadata(path)).toBeUndefined();
    await writeFile(path, JSON.stringify({ ...metadata, id: "../../etc" }));
    expect(await readMetadata(path)).toBeUndefined();
  });

  it("has nowhere to put anything else, such as a token", async () => {
    await expect(
      writeMetadata(path, { ...metadata, token: "x" } as SandboxMetadata),
    ).rejects.toThrow();
    await writeFile(path, JSON.stringify({ ...metadata, env: { A: "1" } }));
    expect(await readMetadata(path)).toBeUndefined();
  });

  it("writes atomically (no temp file left behind)", async () => {
    await writeMetadata(path, metadata);
    await writeMetadata(path, { ...metadata, state: "paused", pid: undefined });
    await expect(readFile(`${path}.tmp`)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readMetadata(path))?.state).toBe("paused");
  });
});
