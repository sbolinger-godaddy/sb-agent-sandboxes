/**
 * Builds the pi-ai `Models` collection from config.
 *
 * Extension point: each provider type in `ProviderConfigSchema` maps to one
 * factory here returning a pi-ai `Provider`. A new provider type adds a
 * schema variant and a factory; nothing else in the control plane changes.
 *
 * Security contract: provider credentials are resolved from the
 * `SecretBackend` at request time (see `secret-auth.ts`), only in the control
 * plane. Sandboxes never receive them and have no route to providers.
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
import { createFakeProvider } from "./fake.js";
import { secretApiKeyAuth } from "./secret-auth.js";
import { createSigV4GatewayProvider, type SigV4GatewayDeps } from "./sigv4.js";

export { awsCredentials, cachedCredentials } from "./aws-credentials.js";
export { createFakeProvider, scriptedResponse } from "./fake.js";
export { secretApiKeyAuth } from "./secret-auth.js";
export { createSigV4GatewayProvider, SIGV4_GATEWAY_FORMATS } from "./sigv4.js";
export { sigv4Fetch } from "./sigv4-fetch.js";

export interface ProviderDeps extends SigV4GatewayDeps {
  /** Required for providers that name an `apiKeySecret`. */
  secrets?: SecretBackend;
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
      }));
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
