import { describe, expect, it } from "vitest";
import { requestHeadersForUpstream, responseHeadersForSandbox } from "./headers.js";

describe("requestHeadersForUpstream", () => {
  it("drops hop-by-hop, Connection-named and Proxy-* headers", () => {
    expect(
      requestHeadersForUpstream({
        host: "a.test",
        connection: "keep-alive, X-Secret-Hop",
        "keep-alive": "timeout=5",
        "x-secret-hop": "1",
        "proxy-authorization": "Basic eDp5",
        "proxy-connection": "keep-alive",
        "proxy-anything": "1",
        te: "trailers",
        upgrade: "h2c",
        expect: "100-continue",
        "transfer-encoding": "chunked",
        accept: "*/*",
      }),
    ).toEqual({ host: "a.test", accept: "*/*" });
  });
});

describe("responseHeadersForSandbox", () => {
  it("drops hop-by-hop headers, keeps the rest in order", () => {
    expect(
      responseHeadersForSandbox([
        "Content-Type",
        "text/plain",
        "Connection",
        "X-Hop",
        "X-Hop",
        "1",
        "Proxy-Authenticate",
        "Basic",
        "Set-Cookie",
        "a=1",
        "Set-Cookie",
        "b=2",
      ]),
    ).toEqual(["Content-Type", "text/plain", "Set-Cookie", "a=1", "Set-Cookie", "b=2"]);
  });
});
