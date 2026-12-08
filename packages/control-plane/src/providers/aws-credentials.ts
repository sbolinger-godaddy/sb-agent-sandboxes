/**
 * AWS credentials for providers that sign with SigV4: the default Node
 * chain (on the sandbox host, the instance role), optionally exchanged for
 * a whitelisted role with `sts:AssumeRole`.
 *
 * Security contract: credentials live only in this process's memory, are
 * refreshed five minutes before they expire, and are never logged or sent
 * anywhere but to AWS (STS) and the signed request's own endpoint.
 */
import { fromNodeProviderChain, fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from "@smithy/types";

const REFRESH_BEFORE_MS = 5 * 60_000;

export interface AwsCredentialOptions {
  region: string;
  /** Assume this role (from the default chain's identity) before signing. */
  assumeRoleArn?: string;
  /** Default `sb-agent-sandboxes`; shows in the role's CloudTrail events. */
  roleSessionName?: string;
}

export function awsCredentials(options: AwsCredentialOptions): AwsCredentialIdentityProvider {
  const base = fromNodeProviderChain();
  const provider = options.assumeRoleArn
    ? fromTemporaryCredentials({
        masterCredentials: base,
        params: {
          RoleArn: options.assumeRoleArn,
          RoleSessionName: options.roleSessionName ?? "sb-agent-sandboxes",
          DurationSeconds: 3600,
        },
        clientConfig: { region: options.region },
      })
    : base;
  return cachedCredentials(provider);
}

/** Calls `provider` again only when the cached credentials are close to expiry. */
export function cachedCredentials(
  provider: AwsCredentialIdentityProvider,
  now: () => number = Date.now,
): AwsCredentialIdentityProvider {
  let current: { credentials: Promise<AwsCredentialIdentity>; expiresAt: number } | undefined;
  return () => {
    if (current && now() < current.expiresAt - REFRESH_BEFORE_MS) return current.credentials;
    // One refresh shared by concurrent callers; a failed one is forgotten.
    const entry = {
      credentials: provider().then((c) => {
        entry.expiresAt = c.expiration?.getTime() ?? Number.POSITIVE_INFINITY;
        return c;
      }),
      expiresAt: Number.POSITIVE_INFINITY,
    };
    current = entry;
    entry.credentials.catch(() => {
      if (current === entry) current = undefined;
    });
    return entry.credentials;
  };
}
