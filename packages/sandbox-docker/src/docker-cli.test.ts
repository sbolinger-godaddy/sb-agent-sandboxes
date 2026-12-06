import { describe, expect, it } from "vitest";
import { DockerCliError } from "./docker-cli.js";

describe("DockerCliError.isNotFound", () => {
  it.each([
    "Error: No such container: sb-abc",
    "Error: No such object: sb-abc",
    "Error response from daemon: network sb-sandboxes not found",
    "Error response from daemon: No such network: sb-sandboxes",
  ])("recognizes %j", (stderr) => {
    expect(new DockerCliError(["inspect"], stderr, 1).isNotFound).toBe(true);
  });

  it("does not misclassify other failures", () => {
    expect(new DockerCliError(["run"], "Error: image not found locally", 125).isNotFound).toBe(
      false,
    );
    expect(new DockerCliError(["run"], "permission denied", 1).isNotFound).toBe(false);
  });
});
