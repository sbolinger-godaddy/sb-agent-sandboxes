/**
 * Egress audit log: one structured record per decision.
 *
 * Contract: records hold destinations, methods, paths (without the query
 * string), decisions and whether a credential was injected. Never header
 * values, credentials, secret names' values, or request/response bodies.
 */
import { createWriteStream, type WriteStream } from "node:fs";

export interface AuditRecord {
  time: string;
  sandboxId: string;
  host: string;
  port: number;
  scheme: "http" | "https";
  /** `http`: plain proxied request; `tunnel`: opaque CONNECT; `inspect`: TLS-terminated request. */
  mode: "http" | "tunnel" | "inspect";
  /** Only when the broker could see the request (`http`, `inspect`). */
  method?: string;
  path?: string;
  /** `error`: allowed, but the broker could not complete it (upstream or credential failure). */
  decision: "allow" | "deny" | "error";
  ruleIndex?: number;
  reason?: string;
  injected: boolean;
  /** True when secret bytes in an upstream response were redacted before reaching the sandbox. */
  redacted?: boolean;
}

/** Where audit records go. Implementations must not drop records silently. */
export interface AuditSink {
  write(record: AuditRecord): void;
  close?(): Promise<void>;
}

/** JSON lines through `write` (default: stderr). */
export function jsonLinesAuditSink(
  write: (line: string) => void = (line) => process.stderr.write(line),
): AuditSink {
  return { write: (record) => write(`${JSON.stringify({ msg: "egress", ...record })}\n`) };
}

/** Appends JSON lines to `path` (opened `O_APPEND`, created 0600). */
export function fileAuditSink(path: string): AuditSink {
  const stream: WriteStream = createWriteStream(path, { flags: "a", mode: 0o600 });
  return {
    write: (record) => {
      stream.write(`${JSON.stringify(record)}\n`);
    },
    close: () =>
      new Promise((resolve, reject) => {
        stream.end((error?: Error | null) => (error ? reject(error) : resolve()));
      }),
  };
}

export function teeAuditSink(...sinks: AuditSink[]): AuditSink {
  return {
    write: (record) => {
      for (const sink of sinks) sink.write(record);
    },
    close: async () => {
      await Promise.all(sinks.map((sink) => sink.close?.()));
    },
  };
}

/** Request path for the audit log: no query string or fragment, at most 512 characters. */
export function auditPath(target: string): string {
  return (target.split(/[?#]/, 1)[0] ?? "").slice(0, 512);
}
