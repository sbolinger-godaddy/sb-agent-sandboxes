/**
 * A fake STS for tests: answers presigned `GetCallerIdentity` requests and
 * verifies their SigV4 signature the way STS does, by re-signing the request
 * it received (same headers, date and expiry) with the caller's secret key.
 * Test-only; not exported from the package.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Sha256 } from "@aws-crypto/sha256-js";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";

export interface FakeIdentity {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  arn: string;
}

export interface FakeSts {
  readonly url: string;
  readonly requests: number;
  close(): Promise<void>;
}

export async function startFakeSts(identities: readonly FakeIdentity[]): Promise<FakeSts> {
  let requests = 0;
  const server: Server = createServer((request, response) => {
    requests++;
    void (async () => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const q = url.searchParams;
      const [accessKeyId, date, region] = (q.get("X-Amz-Credential") ?? "").split("/");
      const identity = identities.find((i) => i.accessKeyId === accessKeyId);
      const amzDate = q.get("X-Amz-Date") ?? "";
      const signedHeaders = (q.get("X-Amz-SignedHeaders") ?? "").split(";");
      const headers: Record<string, string> = {};
      for (const name of signedHeaders) headers[name] = String(request.headers[name] ?? "");
      let valid = false;
      if (identity && date && region && q.get("Action") === "GetCallerIdentity") {
        const signer = new SignatureV4({
          service: "sts",
          region,
          credentials: identity,
          sha256: Sha256,
        });
        const signingDate = new Date(
          `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`,
        );
        const expected = await signer.presign(
          new HttpRequest({
            method: request.method ?? "GET",
            protocol: "http:",
            hostname: headers.host ?? "",
            path: url.pathname,
            query: { Action: "GetCallerIdentity", Version: q.get("Version") ?? "" },
            headers,
          }),
          { expiresIn: Number(q.get("X-Amz-Expires")), signingDate },
        );
        valid = expected.query?.["X-Amz-Signature"] === q.get("X-Amz-Signature");
        const expiredAt = signingDate.getTime() + Number(q.get("X-Amz-Expires")) * 1000;
        if (Date.now() > expiredAt + 300_000) valid = false;
      }
      if (!valid || !identity) {
        response.writeHead(403, { "content-type": "text/xml" });
        response.end(
          "<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code></Error></ErrorResponse>",
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/xml" });
      response.end(
        `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${identity.arn}</Arn><UserId>AIDAEXAMPLE</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`,
      );
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get requests() {
      return requests;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
