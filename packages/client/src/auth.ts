/**
 * How `sb` authenticates to the API (`--auth`). Each scheme matches one of
 * the control plane's authenticators (docs/auth.md):
 *
 * - `token`: the operator token from `<stateDir>/api-token`;
 * - `sigv4`: a fresh presigned `sts:GetCallerIdentity` per request, signed
 *   with the local AWS credential chain (`AWS_PROFILE`, SSO, environment);
 * - `mtls`: a client certificate and key, over HTTPS.
 *
 * Credentials are sent only to the configured API URL.
 */
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { sigv4AuthorizationHeader } from "@sb-agent-sandboxes/control-plane/client";
import type { AwsCredentialIdentityProvider } from "@smithy/types";

export interface ClientAuth {
  /** `Authorization` header value for one request; called per request. */
  authorization(method: string, path: string): Promise<string | undefined>;
  /** TLS client certificate, for mTLS. */
  readonly tls?: { cert: Buffer; key: Buffer; ca?: Buffer };
}

export function tokenAuth(token: string): ClientAuth {
  return { authorization: async () => `Bearer ${token}` };
}

export interface SigV4ClientOptions {
  region: string;
  /** Named profile from the AWS config; default `AWS_PROFILE` or `default`. */
  profile?: string;
  audience?: string;
  stsEndpoint?: string;
  /** Default: the AWS SDK's Node credential chain. */
  credentials?: AwsCredentialIdentityProvider;
}

export function sigv4Auth(options: SigV4ClientOptions): ClientAuth {
  const credentials =
    options.credentials ??
    fromNodeProviderChain(options.profile ? { profile: options.profile } : {});
  return {
    authorization: (method, path) =>
      sigv4AuthorizationHeader(method, path, {
        region: options.region,
        credentials,
        ...(options.audience ? { audience: options.audience } : {}),
        ...(options.stsEndpoint ? { stsEndpoint: options.stsEndpoint } : {}),
      }),
  };
}

export function mtlsAuth(tls: { cert: Buffer; key: Buffer; ca?: Buffer }): ClientAuth {
  return { authorization: async () => undefined, tls };
}
