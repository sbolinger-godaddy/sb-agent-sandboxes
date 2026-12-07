/**
 * The config drive: a small read-only block device (`/dev/vdb` in the
 * guest) through which the host hands the guest its public boot
 * configuration. It is a plain ustar archive, which is already a whole
 * number of 512-byte sectors, so the host needs no `mkfs` or loop mount
 * and the guest reads it with `tar -xf /dev/vdb`.
 *
 * Contents (see `images/base/rootfs/usr/sbin/sb-init`):
 * - `env`: `KEY=VALUE` lines, the ONLY environment the guest agent and
 *   dockerd get (the proxy and CA settings from `guestProxyEnv`);
 * - `ca.pem`: the egress broker's CA certificate.
 *
 * Security contract: everything on this drive is public. It must never
 * carry a secret: the guest can read it, and it is part of the sandbox's
 * persisted state.
 */

export interface ConfigDriveFile {
  name: string;
  data: string;
}

/** Validates and formats the `env` file. Keys and values must not need quoting. */
export function envFile(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid env key ${key}`);
      if (/[\s'"\\$`]/.test(value)) throw new Error(`env value for ${key} needs quoting`);
      return `${key}=${value}\n`;
    })
    .join("");
}

export function configDriveFiles(input: {
  env: Record<string, string>;
  caCertificatePem?: string;
}): ConfigDriveFile[] {
  return [
    { name: "env", data: envFile(input.env) },
    ...(input.caCertificatePem ? [{ name: "ca.pem", data: input.caCertificatePem }] : []),
  ];
}

const BLOCK = 512;
/** tar's conventional record size; GNU tar warns on archives that are not a multiple. */
const RECORD = 20 * BLOCK;

/** A ustar archive of regular files, mode 0444, owned by root, mtime 0 (reproducible). */
export function tarArchive(files: ConfigDriveFile[]): Buffer {
  const parts: Buffer[] = [];
  for (const file of files) {
    const data = Buffer.from(file.data, "utf8");
    parts.push(tarHeader(file.name, data.length), data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  // End of archive: two zero blocks, then pad to a whole record.
  parts.push(Buffer.alloc(2 * BLOCK));
  const length = parts.reduce((n, b) => n + b.length, 0);
  const total = Math.ceil(length / RECORD) * RECORD;
  parts.push(Buffer.alloc(total - length));
  return Buffer.concat(parts);
}

function tarHeader(name: string, size: number): Buffer {
  if (!/^[A-Za-z0-9._-]{1,99}$/.test(name)) throw new Error(`invalid config drive file ${name}`);
  const header = Buffer.alloc(BLOCK);
  const field = (offset: number, length: number, value: string) =>
    header.write(value, offset, length, "ascii");
  const octal = (offset: number, length: number, value: number) =>
    field(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  field(0, 100, name);
  octal(100, 8, 0o444);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  field(148, 8, " ".repeat(8)); // checksum placeholder
  field(156, 1, "0"); // regular file
  field(257, 6, "ustar\0");
  field(263, 2, "00");
  field(265, 32, "root");
  field(297, 32, "root");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  field(148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  return header;
}
