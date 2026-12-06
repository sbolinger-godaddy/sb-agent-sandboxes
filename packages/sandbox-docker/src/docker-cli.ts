import { execFile } from "node:child_process";

/** A `docker` CLI invocation failed. `stderr` is Docker's own message. */
export class DockerCliError extends Error {
  override readonly name = "DockerCliError";
  constructor(
    readonly args: readonly string[],
    readonly stderr: string,
    readonly exitCode: number | null,
  ) {
    super(`docker ${args[0] ?? ""} failed (exit ${exitCode}): ${stderr.trim() || "no output"}`);
  }

  /** Docker reported that the object does not exist. */
  get isNotFound(): boolean {
    // Wording differs across Docker versions and object types.
    return /no such (container|object|network)|(network|container) \S+ not found/i.test(
      this.stderr,
    );
  }
}

export interface DockerCli {
  /**
   * Runs `docker <args>` and returns stdout (plus stderr, appended, with
   * `includeStderr`). Rejects with {@link DockerCliError}.
   */
  run(args: readonly string[], options?: { includeStderr?: boolean }): Promise<string>;
  /** The binary used for streaming commands (`docker exec -i`). */
  readonly binary: string;
}

/**
 * Talks to Docker through its CLI rather than a client library: it honours
 * the user's Docker context and `DOCKER_HOST` exactly like a terminal does,
 * and keeps this package dependency-free.
 */
export function dockerCli(binary = "docker"): DockerCli {
  return {
    binary,
    run: (args, options = {}) =>
      new Promise((resolve, reject) => {
        execFile(binary, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
          if (!error) return resolve(options.includeStderr ? stdout + stderr : stdout);
          const code = typeof error.code === "number" ? error.code : null;
          reject(new DockerCliError(args, stderr || error.message, code));
        });
      }),
  };
}
