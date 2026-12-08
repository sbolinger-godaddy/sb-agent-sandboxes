import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Sha256 } from "@aws-crypto/sha256-js";
import type { Message } from "@earendil-works/pi-ai";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import { afterEach, describe, expect, it } from "vitest";
import {
  type IamTokenExchangeAuthConfig,
  IamTokenExchangeAuthSchema,
  ProviderConfigSchema,
} from "../config.js";
import { jsonLogger } from "../log.js";
import { createIamTokenExchangeAuth, jwtExpiryMs } from "./iam-token-exchange.js";
import { buildModels } from "./index.js";

const credentials = {
  accessKeyId: "AKIATOKENEXAMPLE",
  secretAccessKey: "token-secret-example",
  sessionToken: "token-session-example",
};
const awsCredentials = () => async () => credentials;
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function listen(
  handler: (request: IncomingMessage, payload: Buffer, response: ServerResponse) => Promise<void>,
): Promise<string> {
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
      await handler(request, Buffer.concat(chunks), response);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** What a SigV4-authenticated token endpoint checks, by re-signing the request. */
async function verify(
  request: IncomingMessage,
  payload: Buffer,
  expected: { service: string; region: string },
): Promise<{ ok: boolean; signedHeaders: string[] }> {
  const auth = String(request.headers.authorization ?? "");
  const m =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      auth,
    );
  if (
    !m ||
    m[1] !== credentials.accessKeyId ||
    m[3] !== expected.region ||
    m[4] !== expected.service
  ) {
    return { ok: false, signedHeaders: [] };
  }
  const signedHeaders = (m[5] as string).split(";");
  // Every header that could change the request's meaning must be signed.
  for (const name of ["host", "x-amz-date", "x-amz-security-token", "user-agent"]) {
    if (request.headers[name] !== undefined && !signedHeaders.includes(name)) {
      return { ok: false, signedHeaders };
    }
  }
  const headers: Record<string, string> = {};
  for (const name of signedHeaders) headers[name] = String(request.headers[name] ?? "");
  const amzDate = headers["x-amz-date"] ?? "";
  const signingDate = new Date(
    `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`,
  );
  const signer = new SignatureV4({
    service: expected.service,
    region: expected.region,
    credentials,
    sha256: Sha256,
  });
  const resigned = await signer.sign(
    new HttpRequest({
      method: request.method ?? "POST",
      protocol: "http:",
      hostname: "placeholder",
      path: new URL(request.url ?? "/", "http://placeholder").pathname,
      headers,
      body: payload,
    }),
    { signingDate, signableHeaders: new Set(signedHeaders) },
  );
  return {
    ok: String(resigned.headers.authorization).endsWith(`Signature=${m[6]}`),
    signedHeaders,
  };
}

interface TokenEndpoint {
  url: string;
  calls: { verified: boolean; signedHeaders: string[]; bodyLength: number; method: string }[];
}

/** A token endpoint for `region` that issues `issue()` to correctly signed, empty POSTs. */
async function tokenEndpoint(
  region: string,
  issue: (call: number) => { status: number; body: string },
): Promise<TokenEndpoint> {
  const calls: TokenEndpoint["calls"] = [];
  const base = await listen(async (request, payload, response) => {
    const { ok, signedHeaders } = await verify(request, payload, {
      service: "execute-api",
      region,
    });
    calls.push({
      verified: ok,
      signedHeaders,
      bodyLength: payload.length,
      method: request.method ?? "",
    });
    if (!ok || request.method !== "POST" || payload.length > 0) {
      response.writeHead(403, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: "invalid signature" }));
      return;
    }
    const { status, body } = issue(calls.length);
    response.writeHead(status, { "content-type": "application/json" }).end(body);
  });
  return { url: `${base}/v2/tokens/AWS_IAM`, calls };
}

const sse = (text: string) => {
  const chunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "gw-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const [head, tail] = [text.slice(0, 3), text.slice(3)];
  return `${chunk({ role: "assistant", content: head })}${chunk({ content: tail })}${chunk({}, "stop")}data: [DONE]\n\n`;
};

interface Gateway {
  baseUrl: string;
  calls: { authorization: string; version: string; body: string }[];
}

/** An OpenAI-compatible gateway that accepts the bearer tokens `accepts` says yes to. */
async function gateway(accepts: (token: string, call: number) => boolean): Promise<Gateway> {
  const calls: Gateway["calls"] = [];
  const base = await listen(async (request, payload, response) => {
    const authorization = String(request.headers.authorization ?? "");
    calls.push({
      authorization,
      version: String(request.headers["x-api-version"] ?? ""),
      body: payload.toString("utf8"),
    });
    const token = /^Bearer (.+)$/.exec(authorization)?.[1] ?? "";
    if (!accepts(token, calls.length)) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "token expired" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" }).end(sse("hello via token"));
  });
  return { baseUrl: `${base}/v1`, calls };
}

function jwt(claims: object): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.c2lnbmF0dXJl`;
}

function provider(baseUrl: string, auth: Partial<IamTokenExchangeAuthConfig>, extra = {}) {
  return ProviderConfigSchema.parse({
    id: "gw",
    type: "openai-compatible",
    baseUrl,
    auth: { type: "iam-token-exchange", ...auth },
    models: [{ id: "gw-model" }],
    ...extra,
  });
}

function authConfig(auth: Partial<IamTokenExchangeAuthConfig>): IamTokenExchangeAuthConfig {
  return IamTokenExchangeAuthSchema.parse({ type: "iam-token-exchange", ...auth });
}

function captureLogs() {
  const lines: string[] = [];
  return { lines, logger: jsonLogger((line) => lines.push(line)) };
}

describe("iam-token-exchange auth", () => {
  it("signs an empty POST to the token endpoint and sends the token as the bearer key", async () => {
    const token = jwt({ sub: "caller", exp: Math.floor(Date.now() / 1000) + 3600 });
    const issuer = await tokenEndpoint("us-west-2", () => ({
      status: 201,
      body: JSON.stringify({ token }),
    }));
    const gw = await gateway((t) => t === token);
    const config = provider(
      gw.baseUrl,
      { tokenEndpoints: [{ url: issuer.url, region: "us-west-2" }] },
      { headers: { "x-api-version": "2024-01-01" } },
    );
    const models = buildModels([config], { awsCredentials });
    const model = models.getModel("gw", "gw-model");
    const reply = await models.complete(model as NonNullable<typeof model>, {
      messages: [user("hi")],
    });

    expect(reply.errorMessage).toBeUndefined();
    expect(reply.content).toEqual([{ type: "text", text: "hello via token" }]);
    expect(issuer.calls).toHaveLength(1);
    expect(issuer.calls[0]).toMatchObject({ verified: true, method: "POST", bodyLength: 0 });
    expect(issuer.calls[0]?.signedHeaders).toEqual(
      expect.arrayContaining(["host", "x-amz-date", "x-amz-security-token", "user-agent"]),
    );
    expect(gw.calls).toEqual([
      { authorization: `Bearer ${token}`, version: "2024-01-01", body: expect.any(String) },
    ]);
  });

  it("streams deltas through the exchanged token", async () => {
    const issuer = await tokenEndpoint("us-west-2", () => ({
      status: 200,
      body: JSON.stringify({ token: "opaque-stream-token" }),
    }));
    const gw = await gateway((t) => t === "opaque-stream-token");
    const models = buildModels(
      [provider(gw.baseUrl, { tokenEndpoints: [{ url: issuer.url, region: "us-west-2" }] })],
      { awsCredentials },
    );
    const model = models.getModel("gw", "gw-model") as NonNullable<
      ReturnType<typeof models.getModel>
    >;
    const deltas: string[] = [];
    for await (const event of models.stream(model, { messages: [user("hi")] })) {
      if (event.type === "text_delta") deltas.push(event.delta);
    }
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join("")).toBe("hello via token");
  });

  it("falls back to the next endpoint, signed for its own region", async () => {
    const down = await tokenEndpoint("us-west-2", () => ({ status: 503, body: "{}" }));
    const notJson = await tokenEndpoint("eu-west-1", () => ({ status: 200, body: "<html>" }));
    const up = await tokenEndpoint("us-east-1", () => ({
      status: 200,
      body: JSON.stringify({ token: "from-fallback" }),
    }));
    const auth = createIamTokenExchangeAuth(
      authConfig({
        tokenEndpoints: [
          { url: "http://127.0.0.1:1/v2/tokens/AWS_IAM", region: "us-west-2" },
          { url: down.url, region: "us-west-2" },
          { url: notJson.url, region: "eu-west-1" },
          { url: up.url, region: "us-east-1" },
        ],
      }),
      { providerId: "gw", awsCredentials },
    );
    expect(await auth.token()).toBe("from-fallback");
    expect(down.calls.map((c) => c.verified)).toEqual([true]);
    expect(notJson.calls.map((c) => c.verified)).toEqual([true]);
    expect(up.calls.map((c) => c.verified)).toEqual([true]);
  });

  it("fails with every endpoint's reason when none issues a token", async () => {
    const noField = await tokenEndpoint("us-west-2", () => ({
      status: 200,
      body: JSON.stringify({ access_token: "elsewhere" }),
    }));
    const auth = createIamTokenExchangeAuth(
      authConfig({
        tokenEndpoints: [
          { url: noField.url, region: "us-west-2" },
          { url: "http://127.0.0.1:1/x", region: "us-east-1" },
        ],
      }),
      { providerId: "gw", awsCredentials },
    );
    const error = await auth.token().catch((e: Error) => e);
    expect(String(error)).toMatch(/no string token.*127\.0\.0\.1:1: fetch failed/);
    expect(String(error)).not.toContain("elsewhere");
  });

  it("reads the token from a configured field", async () => {
    const issuer = await tokenEndpoint("us-west-2", () => ({
      status: 200,
      body: JSON.stringify({ access_token: "custom-field-token" }),
    }));
    const auth = createIamTokenExchangeAuth(
      authConfig({
        tokenEndpoints: [{ url: issuer.url, region: "us-west-2" }],
        tokenField: "access_token",
      }),
      { providerId: "gw", awsCredentials },
    );
    expect(await auth.token()).toBe("custom-field-token");
  });

  it("rejects requests that are unsigned or signed with other credentials", async () => {
    const issuer = await tokenEndpoint("us-west-2", () => ({
      status: 200,
      body: JSON.stringify({ token: "never-issued" }),
    }));
    const unsigned = await fetch(issuer.url, { method: "POST" });
    expect(unsigned.status).toBe(403);

    const auth = createIamTokenExchangeAuth(
      authConfig({
        tokenEndpoints: [{ url: issuer.url, region: "us-west-2" }],
      }),
      {
        providerId: "gw",
        awsCredentials: () => async () => ({ ...credentials, secretAccessKey: "wrong-secret" }),
      },
    );
    await expect(auth.token()).rejects.toThrow(/status 403/);

    const wrongRegion = createIamTokenExchangeAuth(
      authConfig({
        tokenEndpoints: [{ url: issuer.url, region: "us-east-1" }],
      }),
      { providerId: "gw", awsCredentials },
    );
    await expect(wrongRegion.token()).rejects.toThrow(/status 403/);
    expect(issuer.calls.map((c) => c.verified)).toEqual([false, false, false]);
  });

  it("makes one token request for many model calls within cacheSeconds", async () => {
    const issuer = await tokenEndpoint("us-west-2", (n) => ({
      status: 200,
      body: JSON.stringify({ token: `cached-${n}` }),
    }));
    const gw = await gateway(() => true);
    const models = buildModels(
      [provider(gw.baseUrl, { tokenEndpoints: [{ url: issuer.url, region: "us-west-2" }] })],
      { awsCredentials },
    );
    const model = models.getModel("gw", "gw-model") as NonNullable<
      ReturnType<typeof models.getModel>
    >;
    await Promise.all(
      Array.from({ length: 3 }, () => models.complete(model, { messages: [user("hi")] })),
    );
    for (let i = 0; i < 3; i++) await models.complete(model, { messages: [user("hi")] });
    expect(issuer.calls).toHaveLength(1);
    expect(gw.calls).toHaveLength(6);
    expect(new Set(gw.calls.map((c) => c.authorization))).toEqual(new Set(["Bearer cached-1"]));
  });

  it("expires the cache at cacheSeconds, or 30s before the JWT exp if sooner", async () => {
    let now = 1_000_000_000_000;
    const tokens = [
      jwt({ exp: now / 1000 + 120 }), // expires before cacheSeconds
      "not-a-jwt", // cached for cacheSeconds
      "next",
    ];
    const issuer = await tokenEndpoint("us-west-2", (n) => ({
      status: 200,
      body: JSON.stringify({ token: tokens[n - 1] }),
    }));
    const auth = createIamTokenExchangeAuth(
      authConfig({
        tokenEndpoints: [{ url: issuer.url, region: "us-west-2" }],
        cacheSeconds: 300,
      }),
      { providerId: "gw", awsCredentials, now: () => now },
    );
    expect(await auth.token()).toBe(tokens[0]);
    now += 89_000;
    expect(await auth.token()).toBe(tokens[0]);
    now += 1_000; // exp - 30s
    expect(await auth.token()).toBe("not-a-jwt");
    now += 299_000;
    expect(await auth.token()).toBe("not-a-jwt");
    now += 1_000;
    expect(await auth.token()).toBe("next");
    expect(issuer.calls).toHaveLength(3);
  });

  it("decodes exp from a JWT payload without trusting anything else", () => {
    expect(jwtExpiryMs(jwt({ exp: 1700000000 }))).toBe(1_700_000_000_000);
    expect(jwtExpiryMs(jwt({ exp: "soon" }))).toBeUndefined();
    expect(jwtExpiryMs(jwt({}))).toBeUndefined();
    expect(jwtExpiryMs("a.%%%.c")).toBeUndefined();
    expect(jwtExpiryMs("opaque")).toBeUndefined();
  });

  it("drops the cached token and retries once when the gateway answers 401", async () => {
    const issuer = await tokenEndpoint("us-west-2", (n) => ({
      status: 200,
      body: JSON.stringify({ token: `token-${n}` }),
    }));
    // The gateway revoked token-1 early; token-2 works.
    const gw = await gateway((t) => t === "token-2");
    const models = buildModels(
      [provider(gw.baseUrl, { tokenEndpoints: [{ url: issuer.url, region: "us-west-2" }] })],
      { awsCredentials },
    );
    const model = models.getModel("gw", "gw-model") as NonNullable<
      ReturnType<typeof models.getModel>
    >;
    const reply = await models.complete(model, { messages: [user("hi")] }, { maxRetries: 0 });
    expect(reply.errorMessage).toBeUndefined();
    expect(reply.content).toEqual([{ type: "text", text: "hello via token" }]);
    expect(gw.calls.map((c) => c.authorization)).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(gw.calls[0]?.body).toBe(gw.calls[1]?.body);
    expect(JSON.parse(gw.calls[1]?.body ?? "{}").messages).toBeDefined();

    // The fresh token is cached for the next call.
    await models.complete(model, { messages: [user("again")] });
    expect(issuer.calls).toHaveLength(2);
  });

  it("retries a 401 only once", async () => {
    const issuer = await tokenEndpoint("us-west-2", (n) => ({
      status: 200,
      body: JSON.stringify({ token: `token-${n}` }),
    }));
    const gw = await gateway(() => false);
    const models = buildModels(
      [provider(gw.baseUrl, { tokenEndpoints: [{ url: issuer.url, region: "us-west-2" }] })],
      { awsCredentials },
    );
    const model = models.getModel("gw", "gw-model") as NonNullable<
      ReturnType<typeof models.getModel>
    >;
    const reply = await models.complete(model, { messages: [user("hi")] }, { maxRetries: 0 });
    expect(reply.stopReason).toBe("error");
    expect(gw.calls).toHaveLength(2);
    expect(issuer.calls).toHaveLength(2);
  });

  it("sends the token to the baseUrl origin only", async () => {
    const issuer = await tokenEndpoint("us-west-2", () => ({
      status: 200,
      body: JSON.stringify({ token: "origin-token" }),
    }));
    const { tokenRetryFetch } = await import("./iam-token-exchange.js");
    const auth = createIamTokenExchangeAuth(
      authConfig({
        tokenEndpoints: [{ url: issuer.url, region: "us-west-2" }],
      }),
      { providerId: "gw", awsCredentials },
    );
    const retrying = tokenRetryFetch({ origin: "https://llm-gateway.example.com", tokens: auth });
    await expect(
      retrying("https://elsewhere.example.com/v1/chat/completions", {
        headers: { authorization: "Bearer origin-token" },
      }),
    ).rejects.toThrow(/refusing/);
  });

  it("never logs the token or its claims", async () => {
    const token = jwt({ sub: "secret-subject-claim", exp: Math.floor(Date.now() / 1000) + 600 });
    const leaky = await tokenEndpoint("us-west-2", () => ({
      status: 500,
      body: JSON.stringify({ token: "token-in-error-body" }),
    }));
    const issuer = await tokenEndpoint("us-east-1", () => ({
      status: 200,
      body: JSON.stringify({ token }),
    }));
    const gw = await gateway((t, call) => t === token && call > 1);
    const { lines, logger } = captureLogs();
    const models = buildModels(
      [
        provider(gw.baseUrl, {
          tokenEndpoints: [
            { url: leaky.url, region: "us-west-2" },
            { url: issuer.url, region: "us-east-1" },
          ],
        }),
      ],
      { awsCredentials, logger },
    );
    const model = models.getModel("gw", "gw-model") as NonNullable<
      ReturnType<typeof models.getModel>
    >;
    const reply = await models.complete(model, { messages: [user("hi")] }, { maxRetries: 0 });
    expect(reply.errorMessage).toBeUndefined();

    const output = lines.join("");
    expect(output).toContain("iam token endpoint failed");
    expect(output).toContain("iam token obtained");
    for (const secret of [
      token,
      ...token.split("."),
      "secret-subject-claim",
      "token-in-error-body",
      credentials.secretAccessKey,
      credentials.sessionToken,
    ]) {
      expect(output).not.toContain(secret);
    }
  });
});

describe("openai-compatible config", () => {
  const base = {
    id: "gw",
    type: "openai-compatible",
    baseUrl: "https://llm-gateway.example.com/v1",
    models: [{ id: "m" }],
  };
  const auth = {
    type: "iam-token-exchange",
    tokenEndpoints: [
      { url: "https://iam-token.us-west-2.example.com/v2/tokens/AWS_IAM", region: "us-west-2" },
    ],
  };

  it("fills in iam-token-exchange defaults", () => {
    const parsed = ProviderConfigSchema.parse({ ...base, auth });
    expect(parsed.type === "openai-compatible" && parsed.auth).toEqual({
      ...auth,
      service: "execute-api",
      tokenField: "token",
      cacheSeconds: 300,
    });
  });

  it("rejects apiKeySecret together with auth", () => {
    const result = ProviderConfigSchema.safeParse({ ...base, apiKeySecret: "KEY", auth });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/either apiKeySecret or auth/);
  });

  it("requires https token endpoints, except on loopback", () => {
    const endpoint = (url: string) =>
      ProviderConfigSchema.safeParse({
        ...base,
        auth: { ...auth, tokenEndpoints: [{ url, region: "us-west-2" }] },
      }).success;
    expect(endpoint("http://iam-token.example.com/v2/tokens")).toBe(false);
    expect(endpoint("http://127.0.0.1:8080/v2/tokens")).toBe(true);
    expect(endpoint("https://iam-token.example.com/v2/tokens")).toBe(true);
    expect(
      ProviderConfigSchema.safeParse({ ...base, auth: { ...auth, tokenEndpoints: [] } }).success,
    ).toBe(false);
    expect(
      ProviderConfigSchema.safeParse({
        ...base,
        auth: { ...auth, tokenEndpoints: [{ url: auth.tokenEndpoints[0]?.url, region: "west" }] },
      }).success,
    ).toBe(false);
  });

  it("accepts static headers but not ones the provider owns", () => {
    expect(
      ProviderConfigSchema.safeParse({ ...base, headers: { "x-api-version": "2024-01-01" } })
        .success,
    ).toBe(true);
    expect(
      ProviderConfigSchema.safeParse({ ...base, headers: { Authorization: "Bearer x" } }).success,
    ).toBe(false);
    expect(ProviderConfigSchema.safeParse({ ...base, headers: { "bad name": "x" } }).success).toBe(
      false,
    );
    expect(ProviderConfigSchema.safeParse({ ...base, headers: { "x-v": "a\nb" } }).success).toBe(
      false,
    );
  });
});
