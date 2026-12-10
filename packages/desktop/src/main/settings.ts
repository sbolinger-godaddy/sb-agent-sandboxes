/**
 * The app's settings: one JSON file in Electron's `userData` directory.
 * Holds no credentials, only where to connect (profile name, region,
 * instance id, port). Invalid or missing values fall back to defaults.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Settings } from "../shared/ipc.js";

export const AWS_PORT_FORWARD_DOCUMENT = "AWS-StartPortForwardingSession";
export const MAX_RECENT_PROFILES = 10;

export const defaultSettings: Settings = {
  awsProfile: "",
  region: "",
  instanceId: "",
  hostPort: 7878,
  ssmDocument: AWS_PORT_FORWARD_DOCUMENT,
  audience: "",
  recentProfiles: [],
};

const PROFILE_NAME = /^[A-Za-z0-9._@+=,-]{1,128}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const INSTANCE_ID = /^(i|mi)-[0-9a-f]{8,17}$/;
const DOCUMENT = /^[A-Za-z0-9_.-]{3,128}$/;
const SANDBOX_PROFILE = /^[^\s]{1,64}$/;

/** Validated settings: anything that fails its check is dropped (defaults apply). */
export function normalizeSettings(input: unknown, base: Settings = defaultSettings): Settings {
  const raw = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const out: Settings = { ...base, recentProfiles: [...base.recentProfiles] };
  const str = (key: string) =>
    typeof raw[key] === "string" ? (raw[key] as string).trim() : undefined;
  const profile = str("awsProfile");
  if (profile !== undefined && (profile === "" || PROFILE_NAME.test(profile)))
    out.awsProfile = profile;
  const region = str("region");
  if (region !== undefined && (region === "" || REGION.test(region))) out.region = region;
  const instanceId = str("instanceId");
  if (instanceId !== undefined && (instanceId === "" || INSTANCE_ID.test(instanceId)))
    out.instanceId = instanceId;
  const document = str("ssmDocument");
  if (document !== undefined && DOCUMENT.test(document)) out.ssmDocument = document;
  const audience = str("audience");
  if (audience !== undefined && audience.length <= 128) out.audience = audience;
  const port = raw.hostPort;
  if (typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536)
    out.hostPort = port;
  if (Array.isArray(raw.recentProfiles)) {
    out.recentProfiles = raw.recentProfiles
      .filter((p): p is string => typeof p === "string" && SANDBOX_PROFILE.test(p))
      .slice(0, MAX_RECENT_PROFILES);
  }
  return out;
}

/** What is still missing before the app can connect. */
export function missingForConnect(settings: Settings): string[] {
  const missing: string[] = [];
  if (!settings.awsProfile) missing.push("AWS profile");
  if (!settings.region) missing.push("region");
  if (!settings.instanceId) missing.push("instance id");
  return missing;
}

export function rememberProfile(settings: Settings, profile: string): Settings {
  if (!SANDBOX_PROFILE.test(profile)) return settings;
  const recentProfiles = [profile, ...settings.recentProfiles.filter((p) => p !== profile)].slice(
    0,
    MAX_RECENT_PROFILES,
  );
  return { ...settings, recentProfiles };
}

export class SettingsStore {
  private current: Settings = defaultSettings;
  readonly path: string;

  constructor(userDataDir: string) {
    this.path = join(userDataDir, "settings.json");
  }

  async load(): Promise<Settings> {
    try {
      this.current = normalizeSettings(JSON.parse(await readFile(this.path, "utf8")));
    } catch {
      this.current = defaultSettings;
    }
    return this.current;
  }

  get(): Settings {
    return this.current;
  }

  async update(patch: Partial<Settings>): Promise<Settings> {
    this.current = normalizeSettings({ ...this.current, ...patch }, this.current);
    await writeJsonAtomic(this.path, this.current);
    return this.current;
  }
}

/** Writes via a temporary file and rename, so a crash never leaves half a file. */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await rename(tmp, path);
}
