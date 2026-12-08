/**
 * Client half of `SigV4Authenticator`: presigns `sts:GetCallerIdentity`
 * for one API request with the caller's AWS credentials (the local default
 * chain: `AWS_PROFILE`, SSO, environment, instance role).
 *
 * Each token is good for one request (the server's replay cache) within
 * `expiresInSeconds`, and only for the method and path it was made for.
 * It carries no secret key: only the access key id, the session token if any,
 * and a signature over this one STS request.
 */
import { randomBytes } from "node:crypto";
import { Sha256 } from "@aws-crypto/sha256-js";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from "@smithy/types";
import {
  DEFAULT_SIGV4_AUDIENCE,
  SIGV4_AUDIENCE_HEADER,
  SIGV4_AUTH_SCHEME,
  SIGV4_BINDING_HEADER,
  SIGV4_MAX_EXPIRES_SECONDS,
  SIGV4_NONCE_HEADER,
  sigv4Binding,
  stsEndpoint,
} from "./sigv4.js";

export interface SigV4TokenOptions {
  region: string;
  credentials: AwsCredentialIdentity | AwsCredentialIdentityProvider;
  audience?: string;
  /** Must be the server's `stsEndpoint` (the signature covers the host). Default regional. */
  stsEndpoint?: string;
  /** Default and maximum 60. */
  expiresInSeconds?: number;
  /** Signing time; default now. */
  signingDate?: Date;
}

/** The `Authorization` header value for `method path`. */
export async function sigv4AuthorizationHeader(
  method: string,
  path: string,
  options: SigV4TokenOptions,
): Promise<string> {
  const expiresIn = options.expiresInSeconds ?? SIGV4_MAX_EXPIRES_SECONDS;
  if (expiresIn < 1 || expiresIn > SIGV4_MAX_EXPIRES_SECONDS) {
    throw new Error(`expiresInSeconds must be between 1 and ${SIGV4_MAX_EXPIRES_SECONDS}`);
  }
  const endpoint = new URL(options.stsEndpoint ?? stsEndpoint(options.region));
  const host = endpoint.host;
  const signer = new SignatureV4({
    service: "sts",
    region: options.region,
    credentials: options.credentials,
    sha256: Sha256,
  });
  const nonce = randomBytes(16).toString("hex");
  const presigned = await signer.presign(
    new HttpRequest({
      method: "GET",
      protocol: endpoint.protocol,
      hostname: host,
      path: "/",
      query: { Action: "GetCallerIdentity", Version: "2011-06-15" },
      headers: {
        host,
        [SIGV4_AUDIENCE_HEADER]: options.audience ?? DEFAULT_SIGV4_AUDIENCE,
        [SIGV4_BINDING_HEADER]: sigv4Binding(method, new URL(path, "http://x").pathname),
        [SIGV4_NONCE_HEADER]: nonce,
      },
    }),
    { expiresIn, ...(options.signingDate ? { signingDate: options.signingDate } : {}) },
  );
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(presigned.query ?? {})) {
    if (typeof value === "string") query.set(key, value);
  }
  return `${SIGV4_AUTH_SCHEME} ${nonce}.${Buffer.from(query.toString(), "utf8").toString("base64url")}`;
}
