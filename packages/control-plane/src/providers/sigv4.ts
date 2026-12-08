/**
 * The `sigv4-gateway` provider: an LLM gateway that authenticates callers
 * by AWS principal (PLAN.md, "LLM providers" and open question 1). It is a
 * thin auth layer over a wire format pi-ai already speaks, chosen by config
 * `format`:
 *
 * - `openai-compatible`: pi-ai's chat-completions API, with every request
 *   signed by `sigv4Fetch` (service from config, default `execute-api`).
 * - `bedrock`: pi-ai's Bedrock ConverseStream API (the AWS SDK's Bedrock
 *   runtime client), pointed at `baseUrl` and given our credentials per
 *   request. The SDK signs it with service `bedrock`, as Bedrock and
 *   Bedrock-compatible gateways expect.
 *
 * Adding a third format: add it to `SIGV4_GATEWAY_FORMATS` and a case in
 * `formatApi()` returning the pi-ai `ProviderStreams` plus how credentials
 * reach it (a signing `fetch` for HTTP+JSON APIs, or `env` credentials for
 * AWS SDK clients). Nothing outside this file changes.
 *
 * Credentials: the AWS default chain (the instance role on the host),
 * optionally exchanged for `assumeRoleArn` (`aws-credentials.ts`). Security
 * contract: like any provider key, they are used only in the control plane,
 * only for requests to `baseUrl`, and never logged, stored or sent to a
 * sandbox (which has no route to the gateway at all).
 */
import {
  createProvider,
  type Model,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { AwsCredentialIdentityProvider } from "@smithy/types";
import type { ProviderConfig } from "../config.js";
import { type AwsCredentialOptions, awsCredentials } from "./aws-credentials.js";
import { sigv4Fetch } from "./sigv4-fetch.js";

export const SIGV4_GATEWAY_FORMATS = ["openai-compatible", "bedrock"] as const;
export type SigV4GatewayConfig = Extract<ProviderConfig, { type: "sigv4-gateway" }>;

export interface SigV4GatewayDeps {
  /** Test seam: credentials for the gateway. Default `awsCredentials()`. */
  awsCredentials?: (options: AwsCredentialOptions) => AwsCredentialIdentityProvider;
  /** Test seam for the openai-compatible format. */
  fetch?: typeof globalThis.fetch;
}

/** Ambient variables that make pi-ai's Bedrock client skip SigV4. */
const AMBIENT_BEDROCK_OVERRIDES = ["AWS_BEARER_TOKEN_BEDROCK", "AWS_BEDROCK_SKIP_AUTH"];

/** Placeholder key for pi-ai's OpenAI client; the signing fetch removes the header it becomes. */
const SIGNED = "sigv4-signed";

export function createSigV4GatewayProvider(
  config: SigV4GatewayConfig,
  deps: SigV4GatewayDeps = {},
): Provider {
  const credentials = (deps.awsCredentials ?? awsCredentials)({
    region: config.region,
    ...(config.assumeRoleArn ? { assumeRoleArn: config.assumeRoleArn } : {}),
  });
  const { api, apiName, auth } = formatApi(config, credentials, deps);
  const models: Model<typeof apiName>[] = config.models.map((m) => ({
    id: m.id,
    name: m.id,
    api: apiName,
    provider: config.id,
    baseUrl: config.baseUrl,
    reasoning: m.reasoning,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  }));
  return createProvider({
    id: config.id,
    name: `SigV4 gateway (${config.id})`,
    baseUrl: config.baseUrl,
    auth: { apiKey: { name: `${config.id} AWS credentials`, resolve: auth } },
    models,
    api,
  });
}

type Resolve = Parameters<typeof createProvider>[0]["auth"]["apiKey"] extends infer A
  ? A extends { resolve: infer R }
    ? R
    : never
  : never;

function formatApi(
  config: SigV4GatewayConfig,
  credentials: AwsCredentialIdentityProvider,
  deps: SigV4GatewayDeps,
): {
  api: ProviderStreams;
  apiName: "openai-completions" | "bedrock-converse-stream";
  auth: Resolve;
} {
  switch (config.format) {
    case "openai-compatible": {
      const base = openAICompletionsApi();
      const signing = sigv4Fetch({
        region: config.region,
        service: config.service ?? "execute-api",
        credentials,
        origin: new URL(config.baseUrl).origin,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      return {
        apiName: "openai-completions",
        api: {
          stream: (model, context, options) =>
            base.stream(model, context, { ...options, fetch: signing }),
          streamSimple: (model, context, options) =>
            base.streamSimple(model, context, { ...options, fetch: signing }),
        },
        auth: async ({ signal }) => {
          signal.throwIfAborted();
          // Resolve once here so "not configured" surfaces as an auth failure, not mid-stream.
          await credentials();
          return { auth: { apiKey: SIGNED }, source: "aws credentials (sigv4)" };
        },
      };
    }
    case "bedrock":
      return {
        apiName: "bedrock-converse-stream",
        api: bedrockConverseStreamApi(),
        // pi-ai's Bedrock client takes explicit credentials and region from the
        // request `env`; these win over ambient AWS_* variables and profiles.
        auth: async ({ signal }) => {
          signal.throwIfAborted();
          // pi-ai would switch to these ambient settings instead of signing with ours.
          for (const name of AMBIENT_BEDROCK_OVERRIDES) {
            if (process.env[name]) {
              throw new Error(
                `provider ${config.id}: unset ${name}; sigv4-gateway signs with AWS credentials only`,
              );
            }
          }
          const c = await credentials();
          return {
            auth: {},
            env: {
              AWS_REGION: config.region,
              AWS_ACCESS_KEY_ID: c.accessKeyId,
              AWS_SECRET_ACCESS_KEY: c.secretAccessKey,
              ...(c.sessionToken ? { AWS_SESSION_TOKEN: c.sessionToken } : {}),
              ...(config.forceHttp1 ? { AWS_BEDROCK_FORCE_HTTP1: "1" } : {}),
            },
            source: "aws credentials (sigv4)",
          };
        },
      };
  }
}
