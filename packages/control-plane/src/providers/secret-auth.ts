import type { ApiKeyAuth } from "@earendil-works/pi-ai";
import type { SecretBackend } from "@sb-agent-sandboxes/core";

/**
 * pi-ai `ApiKeyAuth` that resolves the key from a `SecretBackend` on every
 * request, so a rotated secret needs no restart.
 *
 * Security contract: the key is read in the control plane, handed only to
 * pi-ai's outbound request, and never logged, stored in the conversation,
 * or sent to a sandbox (the sandbox has no route to the model provider at
 * all). Ambient environment variables such as `OPENAI_API_KEY` are
 * deliberately not consulted: config names the one secret to use.
 */
export function secretApiKeyAuth(
  secrets: SecretBackend,
  secretName: string,
  displayName: string,
): ApiKeyAuth {
  return {
    name: displayName,
    resolve: async ({ signal }) => {
      signal.throwIfAborted();
      const bytes = await secrets.get(secretName);
      try {
        return {
          auth: { apiKey: new TextDecoder().decode(bytes) },
          source: `secret ${secretName}`,
        };
      } finally {
        bytes.fill(0);
      }
    },
  };
}
