import { describe, expect, it } from "vitest";
import { SandboxProfileSchema } from "./profile.js";

describe("SandboxProfileSchema", () => {
  it("applies defaults", () => {
    expect(
      SandboxProfileSchema.parse({ name: "base", image: "img:1", egressPolicy: "default" }),
    ).toEqual({
      name: "base",
      image: "img:1",
      cpu: 2,
      memoryMb: 4096,
      egressPolicy: "default",
      idleTimeoutSeconds: 1800,
    });
  });

  it("rejects out-of-range resources", () => {
    const base = { name: "base", image: "img", egressPolicy: "default" };
    expect(SandboxProfileSchema.safeParse({ ...base, cpu: 0 }).success).toBe(false);
    expect(SandboxProfileSchema.safeParse({ ...base, memoryMb: 64 }).success).toBe(false);
    expect(SandboxProfileSchema.safeParse({ ...base, idleTimeoutSeconds: -1 }).success).toBe(false);
  });

  it("rejects invalid names", () => {
    expect(
      SandboxProfileSchema.safeParse({ name: "Has Spaces", image: "i", egressPolicy: "p" }).success,
    ).toBe(false);
  });

  it("does not accept environment variables", () => {
    const parsed = SandboxProfileSchema.parse({
      name: "base",
      image: "img",
      egressPolicy: "p",
      env: { TOKEN: "x" },
    });
    expect(parsed).not.toHaveProperty("env");
  });
});
