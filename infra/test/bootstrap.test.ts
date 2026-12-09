/**
 * `emit-bootstrap` writes what the host runs with `host.ssmDocuments:
 * false`. It must be exactly what the update-host document embeds, or a
 * host bootstrapped through `AWS-RunShellScript` would silently differ from
 * one bootstrapped by the document.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bootstrapCommandLine, emitBootstrap } from "../src/bootstrap.js";
import { exampleConfig, existingConfig, synth } from "./synth.js";

type Join = { "Fn::Join": [string, unknown[]] };

/** The update-host document's run commands, with the state volume's Ref replaced by `volumeId`. */
function documentCommands(volumeId: string): string[] {
  const host = synth().templates.host;
  const [document] = Object.values(host.findResources("AWS::SSM::Document")).filter(
    (d) => d.Properties.DocumentType === "Command",
  );
  const commands = document?.Properties.Content.mainSteps[0].inputs.runCommand as (string | Join)[];
  return commands.map((c) => {
    if (typeof c === "string") return c;
    const parts = c["Fn::Join"][1];
    expect(parts.filter((p) => typeof p !== "string")).toEqual([
      { Ref: expect.stringMatching(/^StateVolume/) },
    ]);
    return parts.map((p) => (typeof p === "string" ? p : volumeId)).join("");
  });
}

describe("emit-bootstrap", () => {
  const volumeId = "vol-0123456789abcdef0";
  const emitted = emitBootstrap(exampleConfig(), volumeId);
  const commands = documentCommands(volumeId);

  it("emits the env the greenfield update-host document embeds", () => {
    const heredoc = commands.find((c) => c.startsWith("cat > /etc/sb/bootstrap.env"));
    expect(heredoc).toBe(
      `cat > /etc/sb/bootstrap.env <<'ENV'\n${emitted["bootstrap.env"].body}ENV`,
    );
  });

  it("emits the script the document embeds, which is the asset unchanged", () => {
    const asset = readFileSync(new URL("../assets/bootstrap.sh", import.meta.url), "utf8");
    expect(emitted["bootstrap.sh"].body).toBe(asset);
    expect(commands).toContain(`cat > /opt/sb/bootstrap.sh <<'SB_BOOTSTRAP'\n${asset}SB_BOOTSTRAP`);
  });

  it("names the artifact keys the bootstrap command fetches", () => {
    const line = bootstrapCommandLine(existingConfig());
    expect(emitted["bootstrap.env"].key).toBe("config/bootstrap.env");
    expect(emitted["bootstrap.sh"].key).toBe("config/bootstrap.sh");
    for (const file of Object.values(emitted)) expect(line).toContain(`/${file.key} `);
  });

  it("runs the bootstrap the way the document does", () => {
    const line = bootstrapCommandLine(existingConfig());
    // Same directories and modes, then the document's own last command.
    expect(line).toContain(commands.find((c) => c.startsWith("install -d")));
    expect(line).toContain(commands.find((c) => c.startsWith("chmod")));
    expect(line.endsWith(`; ${commands.at(-1)}`)).toBe(true);
    // Embeds in --parameters 'commands=["..."]' without escaping (the
    // CLI's shorthand syntax would also split it at a comma).
    expect(line).not.toMatch(/["',\\]/);
  });
});
