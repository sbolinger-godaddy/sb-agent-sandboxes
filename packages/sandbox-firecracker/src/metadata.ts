/**
 * The sidecar file (`sandboxes/<id>/sandbox.json`, 0600) that lets a
 * restarted provider find a sandbox again: its address slot, whether it is
 * paused, and the pid to kill.
 *
 * Security contract: nothing secret is ever written here. No tokens (the
 * Firecracker attachment uses none, and a relay token would be refreshed on
 * reattach anyway), no environment, no credentials. The schema is closed:
 * unknown fields are rejected on read, so nothing can be smuggled in.
 */
import { open, readFile, rename } from "node:fs/promises";
import { z } from "zod";
import { SANDBOX_ID } from "./jail.js";

export const SandboxMetadataSchema = z.strictObject({
  version: z.literal(1),
  id: z.string().regex(SANDBOX_ID),
  profile: z.string().min(1),
  /** Address slot (tap + /30). Absent when the VM has no network device. */
  slot: z.number().int().min(0).optional(),
  /** `running` while a Firecracker process owns the VM; `paused` after a snapshot. */
  state: z.enum(["running", "paused"]),
  /** Firecracker's pid on the host (it leads its own process group), while running. */
  pid: z.number().int().positive().optional(),
  createdAt: z.string(),
});

export type SandboxMetadata = z.infer<typeof SandboxMetadataSchema>;

/** Writes atomically (temp file + rename), mode 0600. */
export async function writeMetadata(path: string, metadata: SandboxMetadata): Promise<void> {
  const parsed = SandboxMetadataSchema.parse(metadata);
  const temp = `${path}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(parsed, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, path);
}

/** Reads the sidecar; `undefined` if it does not exist or is not ours. */
export async function readMetadata(path: string): Promise<SandboxMetadata | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return SandboxMetadataSchema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}
