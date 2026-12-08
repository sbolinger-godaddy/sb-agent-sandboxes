import { createServer, type IncomingMessage } from "node:http";
import { createServer as createH2Server, type Http2ServerRequest } from "node:http2";
import type { AddressInfo } from "node:net";
import { Sha256 } from "@aws-crypto/sha256-js";
import type { Message } from "@earendil-works/pi-ai";
import { EventStreamCodec } from "@smithy/eventstream-codec";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import { fromUtf8, toUtf8 } from "@smithy/util-utf8";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderConfigSchema } from "../config.js";
import { cachedCredentials } from "./aws-credentials.js";
import { buildModels } from "./index.js";
import type { SigV4GatewayConfig } from "./sigv4.js";

const credentials = {
  accessKeyId: "AKIAGATEWAYEXAMPLE",
  secretAccessKey: "gateway-secret-example",
  sessionToken: "gateway-session-example",
};
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function body(request: IncomingMessage | Http2ServerRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Re-signs the received request the way a SigV4 gateway verifies it. */
async function verify(
  request: IncomingMessage | Http2ServerRequest,
  payload: Buffer,
  service: string,
): Promise<boolean> {
  const auth = String(request.headers.authorization ?? "");
  const m =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      auth,
    );
  if (!m || m[1] !== credentials.accessKeyId || m[4] !== service) return false;
  const headers: Record<string, string> = {};
  for (const name of (m[5] as string).split(";")) {
    headers[name] = String(
      request.headers[name] ?? (name === "host" ? request.headers[":authority"] : ""),
    );
  }
  const url = new URL(request.url ?? "/", "http://placeholder");
  const amzDate = headers["x-amz-date"] as string;
  const signingDate = new Date(
    `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`,
  );
  const signer = new SignatureV4({ service, region: m[3] as string, credentials, sha256: Sha256 });
  const expected = await signer.sign(
    new HttpRequest({
      method: request.method ?? "POST",
      protocol: "http:",
      hostname: "placeholder",
      path: url.pathname,
      headers,
      body: payload,
    }),
    { signingDate },
  );
  return String(expected.headers.authorization).endsWith(`Signature=${m[6]}`);
}

function gateway(overrides: Partial<SigV4GatewayConfig>): SigV4GatewayConfig {
  return {
    ...(ProviderConfigSchema.parse({
      id: "gw",
      type: "sigv4-gateway",
      format: "openai-compatible",
      baseUrl: "https://gateway.example.com/v1",
      region: "us-east-1",
      models: [{ id: "gw-model" }],
    }) as SigV4GatewayConfig),
    ...overrides,
  };
}

describe("sigv4-gateway, format openai-compatible", () => {
  it("signs chat-completions requests with SigV4 and sends no bearer key", async () => {
    const seen: { auth: string; verified: boolean; path: string }[] = [];
    const server = createServer((request, response) => {
      void (async () => {
        const payload = await body(request);
        seen.push({
          auth: String(request.headers.authorization),
          verified: await verify(request, payload, "execute-api"),
          path: request.url ?? "",
        });
        response.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: object, finish: string | null = null) =>
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "gw-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        response.end(
          `${chunk({ role: "assistant", content: "signed hello" })}${chunk({}, "stop")}data: [DONE]\n\n`,
        );
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

    const models = buildModels([gateway({ baseUrl })], {
      awsCredentials: () => async () => credentials,
    });
    const model = models.getModel("gw", "gw-model");
    expect(model?.api).toBe("openai-completions");
    const reply = await models.complete(model as NonNullable<typeof model>, {
      messages: [user("hi")],
    });
    expect(reply.content).toEqual([{ type: "text", text: "signed hello" }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe("/v1/chat/completions");
    expect(seen[0]?.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAGATEWAYEXAMPLE\//);
    expect(seen[0]?.auth).not.toContain("Bearer");
    expect(seen[0]?.verified).toBe(true);
  });

  it("signs with a configured service name and refuses other origins", async () => {
    const seen: string[] = [];
    const server = createServer((request, response) => {
      seen.push(String(request.headers.authorization));
      response.writeHead(500).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const models = buildModels([gateway({ baseUrl, service: "llm-gateway" })], {
      awsCredentials: () => async () => credentials,
    });
    const model = models.getModel("gw", "gw-model") as NonNullable<
      ReturnType<typeof models.getModel>
    >;
    await models.complete(model, { messages: [user("hi")] }, { maxRetries: 0 });
    expect(seen[0]).toMatch(/\/us-east-1\/llm-gateway\/aws4_request/);

    const { sigv4Fetch } = await import("./sigv4-fetch.js");
    const signing = sigv4Fetch({
      region: "us-east-1",
      service: "x",
      credentials: async () => credentials,
      origin: "https://gateway.example.com",
    });
    await expect(signing("https://elsewhere.example.com/v1")).rejects.toThrow(/refusing/);
  });
});

describe("sigv4-gateway, format bedrock", () => {
  it("streams Bedrock ConverseStream from the gateway, signed as service bedrock", async () => {
    const codec = new EventStreamCodec(toUtf8, fromUtf8);
    const event = (type: string, payload: object) =>
      codec.encode({
        headers: {
          ":event-type": { type: "string", value: type },
          ":message-type": { type: "string", value: "event" },
          ":content-type": { type: "string", value: "application/json" },
        },
        body: fromUtf8(JSON.stringify(payload)),
      });
    const seen: { path: string; auth: string; token: string; verified: boolean }[] = [];
    const server = createH2Server((request, response) => {
      void (async () => {
        const payload = await body(request);
        seen.push({
          path: request.url,
          auth: String(request.headers.authorization),
          token: String(request.headers["x-amz-security-token"]),
          verified: await verify(request, payload, "bedrock"),
        });
        response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
        for (const frame of [
          event("messageStart", { role: "assistant" }),
          event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "from bedrock" } }),
          event("contentBlockStop", { contentBlockIndex: 0 }),
          event("messageStop", { stopReason: "end_turn" }),
          event("metadata", {
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
            metrics: { latencyMs: 1 },
          }),
        ]) {
          response.write(frame);
        }
        response.end();
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const models = buildModels(
      [
        gateway({
          format: "bedrock",
          baseUrl,
          models: [
            {
              id: "anthropic.claude-gw",
              contextWindow: 200_000,
              maxTokens: 1024,
              reasoning: false,
            },
          ],
        }),
      ],
      { awsCredentials: () => async () => credentials },
    );
    const model = models.getModel("gw", "anthropic.claude-gw");
    expect(model?.api).toBe("bedrock-converse-stream");
    const reply = await models.complete(model as NonNullable<typeof model>, {
      messages: [user("hi")],
    });
    expect(reply.errorMessage).toBeUndefined();
    expect(reply.content).toEqual([{ type: "text", text: "from bedrock" }]);
    expect(seen[0]?.path).toBe("/model/anthropic.claude-gw/converse-stream");
    expect(seen[0]?.auth).toMatch(/Credential=AKIAGATEWAYEXAMPLE\/\d{8}\/us-east-1\/bedrock\//);
    expect(seen[0]?.token).toBe(credentials.sessionToken);
    expect(seen[0]?.verified).toBe(true);
  });

  it("refuses to run while ambient settings would bypass SigV4", async () => {
    const models = buildModels(
      [
        gateway({
          format: "bedrock",
          baseUrl: "https://gateway.example.com",
          models: [{ id: "m", contextWindow: 1000, maxTokens: 100, reasoning: false }],
        }),
      ],
      { awsCredentials: () => async () => credentials },
    );
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "ambient-token");
    try {
      await expect(models.getAuth("gw")).rejects.toThrow(/unset AWS_BEARER_TOKEN_BEDROCK/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await models.getAuth("gw"))?.env?.AWS_ACCESS_KEY_ID).toBe(credentials.accessKeyId);
  });

  it("rejects a non-bedrock service name for the bedrock format", () => {
    const result = ProviderConfigSchema.safeParse({
      id: "gw",
      type: "sigv4-gateway",
      format: "bedrock",
      baseUrl: "https://gateway.example.com",
      region: "us-east-1",
      service: "execute-api",
      models: [{ id: "m" }],
    });
    expect(result.success).toBe(false);
  });
});

describe("cachedCredentials", () => {
  it("shares one refresh among concurrent callers and retries after a failure", async () => {
    let calls = 0;
    const provider = cachedCredentials(async () => {
      calls++;
      if (calls === 1) throw new Error("no credentials yet");
      return credentials;
    });
    const [a, b] = await Promise.allSettled([provider(), provider()]);
    expect([a.status, b.status]).toEqual(["rejected", "rejected"]);
    expect(calls).toBe(1);
    expect(await provider()).toEqual(credentials);
    expect(await provider()).toEqual(credentials);
    expect(calls).toBe(2);
  });

  it("refreshes only within five minutes of expiry", async () => {
    let now = 0;
    let calls = 0;
    const provider = cachedCredentials(
      async () => {
        calls++;
        return { ...credentials, expiration: new Date(now + 3_600_000) };
      },
      () => now,
    );
    await provider();
    await provider();
    expect(calls).toBe(1);
    now += 3_600_000 - 299_000;
    await provider();
    expect(calls).toBe(2);
  });
});
