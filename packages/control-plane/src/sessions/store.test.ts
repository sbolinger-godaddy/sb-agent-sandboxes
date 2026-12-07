import { describe, expect, it } from "vitest";
import { LEGACY_OWNER, SessionsDoc } from "./store.js";

describe("SessionsDoc", () => {
  it("migrates version 1 records: the operator owns them, activity starts at creation", () => {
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
    expect(migrate?.(v1, 1)).toEqual({
      sessions: {
        "1": {
          ...v1.sessions["1"],
          owner: LEGACY_OWNER,
          activeAt: 42,
          pausedAt: null,
          retiredSandbox: null,
        },
      },
    });
  });
});
