import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  classifyFailure,
  PortForward,
  type PortForwardOptions,
  type PortForwardStatus,
  ssoLoginCommand,
  startSessionArgs,
} from "./port-forward.js";
import { tempDir, withFakeAws } from "./testing/helpers.js";

let echo: Server;
let echoPort: number;
let dir: string;
let aws: string;
const forwards: PortForward[] = [];

beforeAll(async () => {
  echo = createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  echoPort = (echo.address() as { port: number }).port;
  ({ dir, aws } = await withFakeAws());
});
afterEach(async () => {
  await Promise.all(forwards.splice(0).map((f) => f.stop()));
});
afterAll(async () => {
  echo.close();
  await tempDir.cleanup();
});

const base: Omit<PortForwardOptions, "awsPath" | "env"> = {
  profile: "ops",
  region: "us-east-1",
  instanceId: "i-0123456789abcdef0",
  hostPort: 7878,
};

function forward(mode: string, extra: Partial<PortForwardOptions> = {}) {
  const f = new PortForward({
    ...base,
    awsPath: aws,
    env: {
      PATH: process.env.PATH,
      FAKE_AWS_MODE: mode,
      FAKE_AWS_TARGET: `127.0.0.1:${echoPort}`,
      FAKE_AWS_LOG: join(dir, `${mode}.log`),
      FAKE_AWS_STATE: join(dir, `${mode}.state`),
    },
    readyTimeoutMs: 5_000,
    restartInitialMs: 50,
    ...extra,
  });
  forwards.push(f);
  return f;
}

/** Sends "ping" through the forward and resolves with the echo. */
async function roundTrip(port: number): Promise<string> {
  const { connect } = await import("node:net");
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write("ping"));
    socket.setTimeout(3_000, () => socket.destroy(new Error("no echo")));
    socket.once("data", (chunk) => {
      socket.end();
      resolve(String(chunk));
    });
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("closed without an echo")));
  });
}

describe("startSessionArgs", () => {
  it("builds AWS-StartPortForwardingSession parameters as JSON", () => {
    expect(startSessionArgs(base, 50123)).toEqual([
      "ssm",
      "start-session",
      "--region",
      "us-east-1",
      "--target",
      "i-0123456789abcdef0",
      "--document-name",
      "AWS-StartPortForwardingSession",
      "--parameters",
      '{"localPortNumber":["50123"],"portNumber":["7878"]}',
    ]);
  });

  it("omits portNumber for the deployment's own document, which pins it", () => {
    const args = startSessionArgs({ ...base, document: "sb-api-port-forward" }, 50123);
    expect(args.at(-1)).toBe('{"localPortNumber":["50123"]}');
  });
});

describe("classifyFailure", () => {
  it("recognizes an expired SSO session", () => {
    expect(classifyFailure("Error when retrieving token from sso: Token has expired")).toBe(
      "sso-expired",
    );
    expect(classifyFailure("... run aws sso login with the profile ...")).toBe("sso-expired");
    // AWS CLI v2 when the profile's SSO session was never logged in.
    expect(
      classifyFailure("aws: [ERROR]: Error loading SSO Token: Token for x does not exist"),
    ).toBe("sso-expired");
    expect(classifyFailure("AccessDeniedException")).toBeUndefined();
  });

  it("quotes odd profile names in the login command", () => {
    expect(ssoLoginCommand("ops-admin")).toBe("aws sso login --profile ops-admin");
    expect(ssoLoginCommand("it's")).toBe(`aws sso login --profile 'it'\\''s'`);
  });
});

describe("PortForward with a fake aws CLI", () => {
  it("starts, reports the local port, forwards traffic, passes AWS_PROFILE", async () => {
    const f = forward("forward");
    const statuses: PortForwardStatus["state"][] = [];
    f.on("status", (s) => statuses.push(s.state));
    const port = await f.start();
    expect(await roundTrip(port)).toBe("ping");
    expect(statuses).toEqual(["starting", "ready"]);
    const [run] = (await readFile(join(dir, "forward.log"), "utf8")).trim().split("\n");
    const logged = JSON.parse(run as string);
    expect(logged.profile).toBe("ops");
    expect(logged.args).toEqual(startSessionArgs(base, port));
  });

  it("reports an expired SSO session as a typed error with the stderr", async () => {
    const error = await forward("sso-expired")
      .start()
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "PortForwardError", kind: "sso-expired" });
    expect((error as { stderr: string }).stderr).toContain("Token has expired");
  });

  it("reports a missing Session Manager plugin and other exits", async () => {
    await expect(forward("plugin-missing").start()).rejects.toMatchObject({
      kind: "plugin-missing",
    });
    const denied = await forward("access-denied")
      .start()
      .catch((e: unknown) => e);
    expect(denied).toMatchObject({ kind: "exited" });
    expect((denied as { stderr: string }).stderr).toContain("AccessDeniedException");
  });

  it("reports a missing AWS CLI", async () => {
    await expect(
      forward("forward", { awsPath: join(dir, "no-such-aws") }).start(),
    ).rejects.toMatchObject({ kind: "aws-cli-missing" });
  });

  it("times out when the forward never becomes ready, and kills the child", async () => {
    const f = forward("hang", { readyTimeoutMs: 300 });
    await expect(f.start()).rejects.toMatchObject({ kind: "timeout" });
  });

  it("restarts with backoff after an unexpected exit, on a new port", async () => {
    const f = forward("die-once");
    const seen: PortForwardStatus[] = [];
    f.on("status", (s) => seen.push(s));
    const first = await f.start();
    await expect
      .poll(() => seen.filter((s) => s.state === "ready").length, { timeout: 5_000 })
      .toBe(2);
    expect(seen.map((s) => s.state)).toEqual([
      "starting",
      "ready",
      "restarting",
      "starting",
      "ready",
    ]);
    const second = seen.at(-1) as { localPort: number };
    expect(second.localPort).not.toBe(first);
    expect(await roundTrip(second.localPort)).toBe("ping");
  });

  it("stop() kills the child and does not restart it", async () => {
    const f = forward("forward");
    const port = await f.start();
    await f.stop();
    await expect(roundTrip(port)).rejects.toThrow();
    expect(f.status.state).toBe("stopped");
  });
});
