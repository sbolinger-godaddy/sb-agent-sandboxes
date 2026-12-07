import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { type AuditSink, fileAuditSink, jsonLinesAuditSink, teeAuditSink } from "./audit.js";

/** Builds the default sink: stderr and/or an append-only file under `stateDir`. */
export async function auditSinkFromConfig(
  stateDir: string,
  config: { stderr: boolean; file: string | null },
): Promise<AuditSink> {
  const sinks: AuditSink[] = [];
  if (config.stderr) sinks.push(jsonLinesAuditSink());
  if (config.file !== null) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    sinks.push(fileAuditSink(resolve(stateDir, config.file)));
  }
  return teeAuditSink(...sinks);
}
