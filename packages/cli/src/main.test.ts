import { ApiClient } from "@sb-agent-sandboxes/client";
import { describe, expect, it, vi } from "vitest";

describe("clientFor", () => {
  it("needs no local config for a remote sigv4 client", async () => {
    const { clientFor } = await import("./main.js");
    const c = await clientFor(undefined, {
      auth: "sigv4",
      url: "http://127.0.0.1:17878",
      region: "us-east-1",
    });
    expect(c).toBeInstanceOf(ApiClient);
    await expect(clientFor(undefined, { auth: "token" })).rejects.toThrow(
      /needs the server's config/,
    );
    vi.stubEnv("AWS_REGION", "");
    try {
      await expect(
        clientFor(undefined, { auth: "sigv4", url: "http://127.0.0.1:1" }),
      ).rejects.toThrow(/needs a region/);
    } finally {
      vi.unstubAllEnvs();
    }
    await expect(
      clientFor(undefined, { auth: "mtls", url: "https://127.0.0.1:1" }),
    ).rejects.toThrow(/--cert and --key/);
  });
});
