/**
 * Test-only SandboxProvider (not exported from the package). Each "sandbox"
 * is served by the real guest agent in-process over a duplex pair, so tests
 * exercise the protocol without Docker. NOT a sandbox: the guest runs with
 * the test process's authority.
 */
import { mkdir, rm } from "node:fs/promises";
import { duplexPair } from "node:stream";
import {
  type Sandbox,
  type SandboxProfile,
  type SandboxProvider,
  type SandboxState,
  UnsupportedError,
} from "@sb-agent-sandboxes/core";
import { serveConnection } from "@sb-agent-sandboxes/guest-agent";

/**
 * A SandboxProvider whose "sandboxes" are directories served by the real
 * guest agent in-process. Survives a SessionManager restart, like Docker.
 */
export class InProcessProvider implements SandboxProvider {
  /** Every sandbox's guest agent runs in this one directory, standing in for `/workspace`. */
  readonly name = "in-process";
  readonly capabilities: { pauseResume: boolean };
  readonly sandboxes = new Map<string, { dir: string; state: SandboxState }>();
  /** Every lifecycle call, in order, e.g. `pause ip-1`. */
  readonly calls: string[] = [];
  created = 0;

  /** With `pauseResume`, pause/resume flip the state like a snapshotting substrate. */
  constructor(
    private readonly root: string,
    options: { pauseResume?: boolean } = {},
  ) {
    this.capabilities = { pauseResume: options.pauseResume ?? false };
  }

  async create(profile: SandboxProfile): Promise<Sandbox> {
    const id = `ip-${++this.created}`;
    const dir = this.root;
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    this.sandboxes.set(id, { dir, state: "running" });
    return this.handle(id, profile);
  }

  async attach(id: string, profile: SandboxProfile): Promise<Sandbox | undefined> {
    return this.sandboxes.has(id) ? this.handle(id, profile) : undefined;
  }

  private handle(id: string, profile: SandboxProfile): Sandbox {
    const box = this.sandboxes.get(id) as { dir: string; state: SandboxState };
    return {
      id,
      profile,
      connect: async () => {
        if (box.state !== "running") throw new Error(`sandbox ${id} is ${box.state}`);
        const [host, guest] = duplexPair();
        serveConnection(guest, { cwd: box.dir });
        return host;
      },
      pause: async () => {
        if (!this.capabilities.pauseResume) throw new UnsupportedError("pause", this.name);
        this.calls.push(`pause ${id}`);
        box.state = "paused";
      },
      resume: async () => {
        if (!this.capabilities.pauseResume) throw new UnsupportedError("resume", this.name);
        this.calls.push(`resume ${id}`);
        box.state = "running";
      },
      destroy: async () => {
        this.calls.push(`destroy ${id}`);
        this.sandboxes.delete(id);
      },
      status: async () => ({ id, state: this.sandboxes.has(id) ? box.state : "destroyed" }),
    };
  }
}
