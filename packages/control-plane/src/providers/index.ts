/**
 * Builds the pi-ai `Models` collection from config.
 *
 * Extension point: each provider type in `ProviderConfigSchema` maps to one
 * factory here returning a pi-ai `Provider`. A new provider type adds a
 * schema variant and a factory; nothing else in the control plane changes.
 *
 * Security contract: provider credentials are resolved at request time, only
 * in the control plane: from the `SecretBackend` (`secret-auth.ts`), or from
 * the host's AWS identity (`sigv4.ts`, `iam-token-exchange.ts`). Sandboxes
 * never receive them and have no route to providers.
 */
import {
  createModels,
  createProvider,
  type Model,
  type Models,
  type Provider,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import type { SecretBackend } from "@sb-agent-sandboxes/core";
import type { ProviderConfig } from "../config.js";
import type { Logger } from "../log.js";
import { createFakeProvider } from "./fake.js";
import { createIamTokenExchangeAuth, tokenRetryFetch } from "./iam-token-exchange.js";
import { secretApiKeyAuth } from "./secret-auth.js";
import { createSigV4GatewayProvider, type SigV4GatewayDeps } from "./sigv4.js";

export { awsCredentials, cachedCredentials } from "./aws-credentials.js";
export { createFakeProvider, scriptedResponse } from "./fake.js";
export { createIamTokenExchangeAuth, jwtExpiryMs, tokenRetryFetch } from "./iam-token-exchange.js";
export { secretApiKeyAuth } from "./secret-auth.js";
export { createSigV4GatewayProvider, SIGV4_GATEWAY_FORMATS } from "./sigv4.js";
export { sigv4Fetch } from "./sigv4-fetch.js";

export interface ProviderDeps extends SigV4GatewayDeps {
  /** Required for providers that name an `apiKeySecret`. */
  secrets?: SecretBackend;
  /** Provider events (never credentials). Default: none. */
  logger?: Logger;
}

function requireSecrets(deps: ProviderDeps, id: string): SecretBackend {
  if (!deps.secrets) throw new Error(`provider ${id} needs a secrets backend`);
  return deps.secrets;
}

export function buildProvider(config: ProviderConfig, deps: ProviderDeps): Provider {
  switch (config.type) {
    case "fake":
      return createFakeProvider(config);
    case "anthropic": {
      const builtin = anthropicProvider();
      const auth = secretApiKeyAuth(
        requireSecrets(deps, config.id),
        config.apiKeySecret,
        "Anthropic API key",
      );
      // Same catalog and API as pi-ai's provider, under the configured id, with only our auth (no OAuth, no env).
      return createProvider({
        id: config.id,
        name: builtin.name,
        ...(builtin.baseUrl ? { baseUrl: builtin.baseUrl } : {}),
        auth: { apiKey: auth },
        models: builtin.getModels().map((model) => ({ ...model, provider: config.id })),
        api: { stream: builtin.stream, streamSimple: builtin.streamSimple },
      });
    }
    case "openai-compatible": {
      const models: Model<"openai-completions">[] = config.models.map((m) => ({
        id: m.id,
        name: m.id,
        api: "openai-completions",
        provider: config.id,
        baseUrl: config.baseUrl,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        ...(config.headers ? { headers: config.headers } : {}),
      }));
      if (config.auth?.type === "iam-token-exchange") {
        const tokens = createIamTokenExchangeAuth(config.auth, {
          providerId: config.id,
          ...(deps.awsCredentials ? { awsCredentials: deps.awsCredentials } : {}),
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          ...(deps.logger ? { logger: deps.logger } : {}),
        });
        const base = openAICompletionsApi();
        const retrying = tokenRetryFetch({
          origin: new URL(config.baseUrl).origin,
          tokens,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
        });
        return createProvider({
          id: config.id,
          baseUrl: config.baseUrl,
          auth: { apiKey: tokens },
          models,
          api: {
            stream: (model, context, options) =>
              base.stream(model, context, { ...options, fetch: retrying }),
            streamSimple: (model, context, options) =>
              base.streamSimple(model, context, { ...options, fetch: retrying }),
          },
        });
      }
      const auth = config.apiKeySecret
        ? secretApiKeyAuth(
            requireSecrets(deps, config.id),
            config.apiKeySecret,
            `${config.id} API key`,
          )
        : { name: config.id, resolve: async () => ({ auth: {} }) };
      return createProvider({
        id: config.id,
        baseUrl: config.baseUrl,
        auth: { apiKey: auth },
        models,
        api: openAICompletionsApi(),
      });
    }
    case "sigv4-gateway":
      return createSigV4GatewayProvider(config, deps);
  }
}

/** A `Models` holding exactly the configured providers. */
export function buildModels(providers: readonly ProviderConfig[], deps: ProviderDeps): Models {
  const models = createModels();
  for (const config of providers) models.setProvider(buildProvider(config, deps));
  return models;
}
