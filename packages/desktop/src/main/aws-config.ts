/**
 * AWS profile names for the profile picker, from the section headers of
 * the AWS config file (`[profile name]`, `[default]`). Only header lines
 * are looked at; no value is read or kept. The shared credentials file is
 * never opened.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** `AWS_CONFIG_FILE`, or `~/.aws/config`. */
export function awsConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AWS_CONFIG_FILE || join(homedir(), ".aws", "config");
}

export function parseProfileNames(text: string): string[] {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*\[\s*([^\]]+?)\s*\]\s*$/.exec(line);
    if (!match) continue;
    const section = match[1] as string;
    if (section === "default") names.add("default");
    const profile = /^profile\s+(\S+)$/.exec(section);
    if (profile) names.add(profile[1] as string);
    // `[sso-session x]`, `[services x]` and others are not profiles.
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

export async function listAwsProfiles(path = awsConfigPath()): Promise<string[]> {
  try {
    return parseProfileNames(await readFile(path, "utf8"));
  } catch {
    return [];
  }
}
