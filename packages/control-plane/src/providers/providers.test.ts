import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { FileSecretBackend, UnsupportedError } from "@sb-agent-sandboxes/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeProviderSchema, ProviderConfigSchema } from "../config.js";
import { buildModels, buildProvider, scriptedResponse } from "./index.js";

const fake = FakeProviderSchema.parse({
  id: "fake",
  type: "fake",
  scripts: [
    { match: "slow", turns: [[{ type: "text", text: "slow script" }]] },
    {
      turns: [
        [{ type: "tool", name: "bash", arguments: { command: "echo hi" } }],
        [{ type: "text", text: "done" }],
      ],
    },
  ],
});

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const assistant = scriptedResponse(fake, []);

describe("fake provider", () => {
  it("answers from the transcript position, so a retried request gets the same turn", () => {
    const first = scriptedResponse(fake, [user("go")]);
    expect(first.stopReason).toBe("toolUse");
    expect(first.content[0]).toMatchObject({ type: "toolCall", name: "bash", id: "fake-0-0" });
    expect(scriptedResponse(fake, [user("go")])).toEqual({
      ...first,
      timestamp: expect.any(Number),
    });

    const second = scriptedResponse(fake, [user("go"), assistant]);
    expect(second).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "done" }] });
  });

  it("picks the script matching the latest user message", () => {
    const reply = scriptedResponse(fake, [user("go"), assistant, user("now the slow part")]);
    expect(reply.content[0]).toMatchObject({ type: "text", text: "slow script" });
  });

  it("starts over for each user message and ends runs past the script", () => {
    expect(scriptedResponse(fake, [user("a"), assistant, user("b")]).stopReason).toBe("toolUse");
    const past = scriptedResponse(fake, [user("a"), assistant, assistant]);
    expect(past.stopReason).toBe("stop");
  });

  it("streams through a Models collection with no key or network", async () => {
    const models = buildModels([fake], {});
    const model = models.getModel("fake", "fake-model");
    expect(model).toBeDefined();
    const reply = await models.complete(model as NonNullable<typeof model>, {
      messages: [user("go")],
    });
    expect(reply.content[0]).toMatchObject({ type: "toolCall", name: "bash" });
  });
});

describe("keyed providers", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-providers-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("resolves the API key from the SecretBackend, never the environment", async () => {
    const path = join(dir, "secrets.json");
    await writeFile(path, JSON.stringify({ OPENAI_KEY: "sk-from-backend" }), { mode: 0o600 });
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-from-env";
    try {
      const config = ProviderConfigSchema.parse({
        id: "local",
        type: "openai-compatible",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKeySecret: "OPENAI_KEY",
        models: [{ id: "m" }],
      });
      const models = buildModels([config], { secrets: new FileSecretBackend({ path }) });
      const auth = await models.getAuth("local");
      expect(auth?.auth.apiKey).toBe("sk-from-backend");
      expect(auth?.source).toBe("secret OPENAI_KEY");
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });

  it("re-keys pi-ai's Anthropic catalog under the configured id", async () => {
    const path = join(dir, "secrets.json");
    await writeFile(path, JSON.stringify({ ANTHROPIC: "sk-ant" }), { mode: 0o600 });
    const config = ProviderConfigSchema.parse({
      id: "claude",
      type: "anthropic",
      apiKeySecret: "ANTHROPIC",
    });
    const models = buildModels([config], { secrets: new FileSecretBackend({ path }) });
    const catalog = models.getModels("claude");
    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog.every((m) => m.provider === "claude")).toBe(true);
    expect((await models.getAuth("claude"))?.auth.apiKey).toBe("sk-ant");
  });

  it("refuses the reserved sigv4-gateway provider with UnsupportedError", () => {
    const config = ProviderConfigSchema.parse({
      id: "gw",
      type: "sigv4-gateway",
      baseUrl: "https://gateway.example.com",
      region: "us-east-1",
    });
    expect(() => buildProvider(config, {})).toThrow(UnsupportedError);
  });
});
