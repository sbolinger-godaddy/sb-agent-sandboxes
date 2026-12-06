import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SecretNotFoundError } from "../errors.js";
import { EnvSecretBackend } from "./env.js";
import { FileSecretBackend } from "./file.js";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("EnvSecretBackend", () => {
  const env = {
    SB_SECRET_GITHUB_TOKEN: "ghp",
    SB_SECRET_EMPTY: "",
    SB_SECRET_: "x",
    HOME: "/home/u",
  };

  it("serves only prefixed variables, with the prefix stripped", async () => {
    const backend = new EnvSecretBackend({ prefix: "SB_SECRET_", env });
    expect(await backend.list()).toEqual(["GITHUB_TOKEN"]);
    expect(text(await backend.get("GITHUB_TOKEN"))).toBe("ghp");
    await expect(backend.get("HOME")).rejects.toBeInstanceOf(SecretNotFoundError);
  });

  it("snapshots the environment at construction", async () => {
    const mutable: Record<string, string> = { P_A: "1" };
    const backend = new EnvSecretBackend({ prefix: "P_", env: mutable });
    mutable.P_B = "2";
    expect(await backend.list()).toEqual(["A"]);
  });

  it("requires a prefix", () => {
    expect(() => new EnvSecretBackend({ prefix: "" })).toThrow();
  });

  it("returns a fresh buffer each call", async () => {
    const backend = new EnvSecretBackend({ prefix: "SB_SECRET_", env });
    const first = await backend.get("GITHUB_TOKEN");
    first.fill(0);
    expect(text(await backend.get("GITHUB_TOKEN"))).toBe("ghp");
  });
});

describe("FileSecretBackend", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-secrets-"));
    path = join(dir, "secrets.json");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const write = async (content: string, mode = 0o600) => {
    await writeFile(path, content);
    await chmod(path, mode);
  };

  it("serves secrets from a JSON file", async () => {
    await write(JSON.stringify({ B: "two", A: "one" }));
    const backend = new FileSecretBackend({ path });
    expect(await backend.list()).toEqual(["A", "B"]);
    expect(text(await backend.get("A"))).toBe("one");
    await expect(backend.get("missing")).rejects.toBeInstanceOf(SecretNotFoundError);
    await expect(backend.get("toString")).rejects.toBeInstanceOf(SecretNotFoundError);
  });

  it("picks up changes without a restart", async () => {
    await write(JSON.stringify({ A: "one" }));
    const backend = new FileSecretBackend({ path });
    await write(JSON.stringify({ A: "rotated" }));
    expect(text(await backend.get("A"))).toBe("rotated");
  });

  it.skipIf(process.platform === "win32")("refuses group- or world-readable files", async () => {
    await write(JSON.stringify({ A: "one" }), 0o644);
    await expect(new FileSecretBackend({ path }).list()).rejects.toThrow(/chmod 600/);
    expect(await new FileSecretBackend({ path, requirePrivateMode: false }).list()).toEqual(["A"]);
  });

  it("does not leak file contents in errors", async () => {
    await write('{"A": "super-secret-value", ');
    await expect(new FileSecretBackend({ path }).list()).rejects.toThrow(/not valid JSON/);
    await write(JSON.stringify({ A: "super-secret-value", B: 42 }));
    const error = await new FileSecretBackend({ path }).list().catch((e: Error) => e);
    expect(String(error)).toMatch(/bad entries: B/);
    expect(String(error)).not.toContain("super-secret-value");
  });
});
