import { lstat, mkdir, open, readdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  type ErrorCode,
  type FileStat,
  type FileType,
  type GuestMessage,
  type HostMessage,
  MAX_FILE_BYTES,
  PROTOCOL_VERSION,
} from "@sb-agent-sandboxes/protocol";

type FsRequest = Extract<HostMessage, { type: "fs.read" | "fs.write" | "fs.list" | "fs.stat" }>;

/**
 * Executes one file operation and returns the reply. Paths are not confined
 * to the working directory: the guest agent acts with the full authority of
 * the sandbox user, the same as an `exec` would. The sandbox boundary, not
 * this code, is what contains the agent.
 */
export async function handleFsRequest(request: FsRequest, cwd: string): Promise<GuestMessage> {
  const path = resolve(cwd, request.path);
  try {
    switch (request.type) {
      case "fs.read":
        return await read(request.id, path, request.maxBytes ?? MAX_FILE_BYTES);
      case "fs.write": {
        if (request.createParents) await mkdir(dirname(path), { recursive: true });
        const data = Buffer.from(request.data, "base64");
        if (data.length > MAX_FILE_BYTES) {
          return error(request.id, "invalid_request", `write exceeds ${MAX_FILE_BYTES} bytes`);
        }
        await writeFile(path, data, request.mode === undefined ? {} : { mode: request.mode });
        return {
          v: PROTOCOL_VERSION,
          type: "fs.write.result",
          id: request.id,
          bytesWritten: data.length,
        };
      }
      case "fs.list": {
        const dirents = await readdir(path, { withFileTypes: true });
        const entries = dirents
          .map((d) => ({ name: d.name, type: fileType(d) }))
          .sort((a, b) => a.name.localeCompare(b.name));
        return { v: PROTOCOL_VERSION, type: "fs.list.result", id: request.id, entries };
      }
      case "fs.stat": {
        const s = await lstat(path);
        const stat: FileStat = {
          type: fileType(s),
          size: s.size,
          mode: s.mode,
          mtimeMs: s.mtimeMs,
        };
        return { v: PROTOCOL_VERSION, type: "fs.stat.result", id: request.id, stat };
      }
    }
  } catch (cause) {
    const e = cause as NodeJS.ErrnoException;
    return error(request.id, errorCode(e.code), e.message);
  }
}

async function read(id: string, path: string, maxBytes: number): Promise<GuestMessage> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return {
      v: PROTOCOL_VERSION,
      type: "fs.read.result",
      id,
      data: buffer.subarray(0, bytesRead).toString("base64"),
      size,
      truncated: size > bytesRead,
    };
  } finally {
    await handle.close();
  }
}

function fileType(entry: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): FileType {
  if (entry.isSymbolicLink()) return "symlink";
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "directory";
  return "other";
}

function errorCode(code: string | undefined): ErrorCode {
  switch (code) {
    case "ENOENT":
    case "ENOTDIR":
      return "not_found";
    case "EACCES":
    case "EPERM":
      return "permission_denied";
    case "EEXIST":
      return "already_exists";
    case "EISDIR":
      return "invalid_request";
    default:
      return "internal";
  }
}

function error(id: string, code: ErrorCode, message: string): GuestMessage {
  return { v: PROTOCOL_VERSION, type: "error", id, code, message };
}
