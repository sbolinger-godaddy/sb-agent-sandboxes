/**
 * A local control plane for trying the app without AWS (by hand; not run
 * by `pnpm test`): the real API server with SigV4 auth, a fake STS that
 * verifies signatures, an in-process sandbox and the scripted `fake` model.
 * It writes a throwaway AWS config whose `demo` profile gets fake
 * credentials from `credential_process`, and prints a JSON line with the
 * environment to start the app with. From the repository root (tsx comes
 * from the infra package):
 *
 *   cd infra && node --conditions=@sb-agent-sandboxes/source --import tsx \
 *     ../packages/desktop/src/main/testing/demo-server.ts
 *
 * Then start the app with that environment, plus `SB_DESKTOP_AWS_CLI`
 * pointing at the fake `aws` (`writeFakeAws()` in `fake-aws.ts`), and
 * connect with profile `demo`, region `us-east-1` and any instance id.
 * Messages containing "ask" make the agent ask a question.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildModels,
  FakeProviderSchema,
  SessionManager,
  SigV4Authenticator,
  silentLogger,
  startApiServer,
} from "@sb-agent-sandboxes/control-plane";
import { InProcessProvider, startFakeSts } from "@sb-agent-sandboxes/control-plane/testing";
import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";

const identity = {
  accessKeyId: "AKIADEMOEXAMPLE",
  secretAccessKey: "demo-secret-example",
  arn: "arn:aws:sts::123456789012:assumed-role/sb-operator/demo",
};

const dir = await mkdtemp(join(tmpdir(), "sb-desktop-demo-"));
const sts = await startFakeSts([identity]);
const fake = FakeProviderSchema.parse({
  id: "fake",
  type: "fake",
  scripts: [
    {
      match: "ask",
      turns: [
        [{ type: "tool", name: "ask_user", arguments: { question: "Which branch should I use?" } }],
        [{ type: "text", text: "Thanks, using that branch." }],
      ],
    },
    {
      turns: [
        [
          {
            type: "tool",
            name: "bash",
            arguments: { command: "printf 'line one\\n\\033[31mred?\\033[0m <b>not bold</b>\\n'" },
          },
        ],
        [{ type: "text", text: "Ran it. Output above is plain text, <i>not HTML</i>." }],
      ],
    },
  ],
});
const sessions = await SessionManager.open({
  databasePath: join(dir, "db.sqlite"),
  models: buildModels([fake], {}),
  defaultModel: { provider: "fake", model: "fake-model" },
  sandboxProvider: new InProcessProvider(join(dir, "workspace")),
  profiles: [SandboxProfileSchema.parse({ name: "base", image: "x", egressPolicy: "none" })],
  workdir: join(dir, "workspace"),
  logger: silentLogger,
  shell: ["sh", "-c"],
});
const server = await startApiServer({
  sessions,
  authenticator: new SigV4Authenticator({
    region: "us-east-1",
    allow: ["arn:aws:iam::123456789012:role/sb-operator"],
    stsEndpoint: sts.url,
  }),
  logger: silentLogger,
  host: "127.0.0.1",
  port: 0,
});
const credentials = JSON.stringify({
  Version: 1,
  AccessKeyId: identity.accessKeyId,
  SecretAccessKey: identity.secretAccessKey,
});
const configFile = join(dir, "aws-config");
await writeFile(
  configFile,
  `[profile demo]\ncredential_process = ${process.execPath} -e 'console.log(process.argv[1])' '${credentials}'\n`,
);
await writeFile(join(dir, "aws-credentials"), "");
const apiPort = Number(new URL(server.url).port);
console.log(
  JSON.stringify({
    apiPort,
    env: {
      AWS_CONFIG_FILE: configFile,
      AWS_SHARED_CREDENTIALS_FILE: join(dir, "aws-credentials"),
      SB_DESKTOP_STS_ENDPOINT: sts.url,
      FAKE_AWS_TARGET: `127.0.0.1:${apiPort}`,
    },
  }),
);
