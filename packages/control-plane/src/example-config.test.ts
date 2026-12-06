import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";

describe("sb.config.example.json", () => {
  it("is a valid config", async () => {
    const url = new URL("../../../sb.config.example.json", import.meta.url);
    const raw: unknown = JSON.parse(await readFile(url, "utf8"));
    expect(parseConfig(raw, "/repo").defaultModel.provider).toBe("fake");
  });
});
