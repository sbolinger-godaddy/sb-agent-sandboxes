import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeAws } from "./fake-aws.js";

const dirs: string[] = [];

export const tempDir = {
  async make(prefix = "sb-desktop-"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  },
  async cleanup(): Promise<void> {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  },
};

export async function withFakeAws(): Promise<{ dir: string; aws: string }> {
  const dir = await tempDir.make();
  return { dir, aws: await writeFakeAws(join(dir, "bin")) };
}
