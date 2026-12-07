import { describe, expect, it } from "vitest";
import { GUEST_CA_BUNDLE_PATH, GUEST_CA_PATH, guestProxyEnv } from "./guest-env.js";

describe("guestProxyEnv", () => {
  it("points every proxy variable at the broker and every CA variable at public files", () => {
    const env = guestProxyEnv("http://10.0.0.1:3128");
    expect(env).toEqual({
      HTTP_PROXY: "http://10.0.0.1:3128",
      HTTPS_PROXY: "http://10.0.0.1:3128",
      http_proxy: "http://10.0.0.1:3128",
      https_proxy: "http://10.0.0.1:3128",
      NO_PROXY: "",
      no_proxy: "",
      NODE_USE_ENV_PROXY: "1",
      NODE_EXTRA_CA_CERTS: GUEST_CA_PATH,
      SSL_CERT_FILE: GUEST_CA_BUNDLE_PATH,
      GIT_SSL_CAINFO: GUEST_CA_BUNDLE_PATH,
      CURL_CA_BUNDLE: GUEST_CA_BUNDLE_PATH,
      REQUESTS_CA_BUNDLE: GUEST_CA_BUNDLE_PATH,
    });
  });
});
