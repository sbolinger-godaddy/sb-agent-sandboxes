import { describe, expect, it } from "vitest";
import { LEGACY_OWNER, SessionsDoc } from "./store.js";

describe("SessionsDoc", () => {
  it("migrates version 1 records: the operator owns them, the idle clock starts now", () => {
    const migrate = SessionsDoc.definition.migrate;
    const v1 = {
      sessions: {
        "1": {
          id: "1",
          profile: "base",
          createdAt: 42,
          archived: false,
          sandbox: { provider: "docker", id: "sb-0123456789ab" },
        },
      },
    };
    const before = Date.now();
    const migrated = migrate?.(v1, 1) as { sessions: Record<string, { activeAt: number }> };
    expect(migrated.sessions["1"]?.activeAt).toBeGreaterThanOrEqual(before);
    expect(migrated).toEqual({
      sessions: {
        "1": {
          ...v1.sessions["1"],
          owner: LEGACY_OWNER,
          activeAt: expect.any(Number),
          pausedAt: null,
          retiredSandbox: null,
        },
      },
    });
  });
});
