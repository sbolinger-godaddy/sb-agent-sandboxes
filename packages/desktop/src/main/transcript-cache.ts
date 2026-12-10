/**
 * Per-session transcript cache: `<userData>/transcripts/<host>/<id>.json`.
 * The server does not replay history to a new subscriber, so this is how
 * the app shows what happened before it (re)opened a session. Each file is
 * bounded (oldest items dropped) and written atomically. Contents are
 * untrusted text from the model and the sandbox, already sanitized by the
 * reducer; the renderer still shows them as plain text only.
 */
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  emptyTranscript,
  type Transcript,
  trimTranscript,
} from "@sb-agent-sandboxes/client/transcript";
import { writeJsonAtomic } from "./settings.js";

export const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

const SAFE = /^[A-Za-z0-9._-]{1,128}$/;

export class TranscriptCache {
  constructor(
    private readonly dir: string,
    private readonly maxBytes = MAX_TRANSCRIPT_BYTES,
  ) {}

  /** `host` scopes ids: session ids are per control plane. */
  private file(host: string, id: string): string {
    if (!SAFE.test(host) || !SAFE.test(id)) throw new Error("invalid session cache key");
    return join(this.dir, host, `${id}.json`);
  }

  async load(host: string, id: string): Promise<Transcript> {
    try {
      const parsed = JSON.parse(await readFile(this.file(host, id), "utf8")) as Transcript;
      if (!Array.isArray(parsed.items) || typeof parsed.nextId !== "number") return emptyTranscript;
      // A cached run cannot still be streaming: the next sync says what is live.
      return { ...parsed, running: false };
    } catch {
      return emptyTranscript;
    }
  }

  async save(host: string, id: string, transcript: Transcript): Promise<void> {
    await writeJsonAtomic(this.file(host, id), trimTranscript(transcript, this.maxBytes));
  }

  async remove(host: string, id: string): Promise<void> {
    await rm(this.file(host, id), { force: true });
  }
}

/** A cache key for a host: region and instance id, which identify one control plane. */
export function hostKey(region: string, instanceId: string): string {
  return `${region}_${instanceId}`.replace(/[^A-Za-z0-9._-]/g, "_");
}
