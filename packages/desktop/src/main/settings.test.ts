import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseProfileNames } from "./aws-config.js";
import {
  defaultSettings,
  MAX_RECENT_PROFILES,
  normalizeSettings,
  rememberProfile,
  SettingsStore,
} from "./settings.js";
import { tempDir } from "./testing/helpers.js";
import { hostKey, TranscriptCache } from "./transcript-cache.js";

afterAll(() => tempDir.cleanup());

describe("parseProfileNames", () => {
  it("lists [default] and [profile x] sections only", () => {
    const text = [
      "[default]",
      "region = us-east-1",
      "[profile ops-admin]",
      "sso_session = corp",
      "[ profile  dev ]",
      "[sso-session corp]",
      "sso_start_url = https://example.invalid/start",
      "[services s3]",
      "# [profile commented]",
      "[profile ops-admin]",
    ].join("\n");
    expect(parseProfileNames(text)).toEqual(["default", "dev", "ops-admin"]);
  });
});

describe("settings", () => {
  it("drops invalid values and keeps defaults", () => {
    const s = normalizeSettings({
      awsProfile: "ops; rm -rf /",
      region: "not a region",
      instanceId: "i-0123456789abcdef0",
      hostPort: 99999,
      ssmDocument: "sb-api-port-forward",
      recentProfiles: ["base", 3, "has space", "browser"],
    });
    expect(s).toEqual({
      ...defaultSettings,
      instanceId: "i-0123456789abcdef0",
      ssmDocument: "sb-api-port-forward",
      recentProfiles: ["base", "browser"],
    });
  });

  it("remembers profiles most recent first, bounded", () => {
    let s = defaultSettings;
    for (let i = 0; i < MAX_RECENT_PROFILES + 3; i++) s = rememberProfile(s, `p${i}`);
    s = rememberProfile(s, "p5");
    expect(s.recentProfiles[0]).toBe("p5");
    expect(s.recentProfiles).toHaveLength(MAX_RECENT_PROFILES);
    expect(new Set(s.recentProfiles).size).toBe(MAX_RECENT_PROFILES);
  });

  it("persists to settings.json (mode 0600) and survives a corrupt file", async () => {
    const dir = await tempDir.make();
    const store = new SettingsStore(dir);
    await store.load();
    await store.update({ awsProfile: "ops", region: "eu-west-1" });
    const again = new SettingsStore(dir);
    expect(await again.load()).toMatchObject({ awsProfile: "ops", region: "eu-west-1" });
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    await writeFile(store.path, "{not json");
    expect(await new SettingsStore(dir).load()).toEqual(defaultSettings);
  });
});

describe("settings seed", () => {
  it("fills empty connection fields from the seed file; saved values win", async () => {
    const dir = await tempDir.make();
    const seed = join(dir, "seed.json");
    await writeFile(
      seed,
      JSON.stringify({
        awsProfile: "ops",
        region: "us-east-1",
        instanceId: "i-0123456789abcdef0",
        defaultProfile: "npm",
        hostPort: 7878,
      }),
    );
    const fresh = new SettingsStore(dir);
    expect(await fresh.load(seed)).toMatchObject({
      awsProfile: "ops",
      region: "us-east-1",
      instanceId: "i-0123456789abcdef0",
      defaultProfile: "npm",
    });
    // A saved region overrides the seed; the still-empty profile is seeded.
    await fresh.update({ region: "eu-west-1", awsProfile: "" });
    const again = await new SettingsStore(dir).load(seed);
    expect(again.region).toBe("eu-west-1");
    expect(again.awsProfile).toBe("ops");
    // A missing or broken seed is ignored.
    expect(await new SettingsStore(await tempDir.make()).load(join(dir, "nope.json"))).toEqual(
      defaultSettings,
    );
    await writeFile(seed, "{not json");
    expect(await new SettingsStore(await tempDir.make()).load(seed)).toEqual(defaultSettings);
  });

  it("validates defaultProfile", () => {
    expect(normalizeSettings({ defaultProfile: "browser" }).defaultProfile).toBe("browser");
    expect(normalizeSettings({ defaultProfile: "has space" }).defaultProfile).toBe("base");
  });
});

describe("TranscriptCache", () => {
  it("round-trips, bounds the size, and refuses path tricks", async () => {
    const dir = await tempDir.make();
    const cache = new TranscriptCache(dir, 400);
    const host = hostKey("us-east-1", "i-0123456789abcdef0");
    const items = Array.from({ length: 30 }, (_, i) => ({
      kind: "user" as const,
      id: i + 1,
      text: `message ${i}`,
    }));
    await cache.save(host, "7", { items, nextId: 31, running: true });
    const loaded = await cache.load(host, "7");
    expect(loaded.items.at(-1)).toEqual(items.at(-1));
    expect(loaded.items.length).toBeLessThan(30);
    expect(loaded.running).toBe(false);
    const raw = await readFile(join(dir, host, "7.json"), "utf8");
    expect(raw.length).toBeLessThanOrEqual(400);
    await expect(cache.save(host, "../escape", loaded)).rejects.toThrow(/invalid/);
    expect((await cache.load(host, "missing")).items).toEqual([]);
  });
});
