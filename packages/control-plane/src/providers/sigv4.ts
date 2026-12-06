/**
 * EXTENSION POINT (not implemented in this slice): an LLM gateway that
 * authenticates by AWS principal, signing each request with SigV4 from the
 * control plane's IAM role (PLAN.md, "LLM providers" and open question 1).
 *
 * Intended shape: a pi-ai `Provider` built with `createProvider()` whose
 * `api` wraps the gateway's wire format (an existing pi-ai API such as
 * `openAICompletionsApi()` if the gateway is OpenAI-compatible) and whose
 * request headers are produced by signing the request with credentials from
 * `@aws-sdk/credential-provider-node`, optionally after assuming a
 * whitelisted role. Credentials stay in the control plane like any other
 * provider key. Nothing outside this file should need to change.
 */
import type { Provider } from "@earendil-works/pi-ai";
import { UnsupportedError } from "@sb-agent-sandboxes/core";
import type { ProviderConfig } from "../config.js";

export function createSigV4GatewayProvider(
  config: Extract<ProviderConfig, { type: "sigv4-gateway" }>,
): Provider {
  throw new UnsupportedError(
    "the sigv4-gateway LLM provider",
    "control-plane",
    `provider ${config.id} is reserved for the AWS SigV4 gateway described in PLAN.md and is not implemented yet`,
  );
}
