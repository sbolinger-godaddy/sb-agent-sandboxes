/**
 * Software the sandbox host installs, pinned by version and SHA-256. Change
 * a version and its checksum together; the bootstrap refuses anything that
 * does not match. Firecracker must match the CI job in
 * `.github/workflows/ci.yml` (the integration tests run that release).
 */
export const HOST_VERSIONS = {
  node: {
    version: "22.23.5",
    /** node-v<version>-linux-x64.tar.xz, from nodejs.org's SHASUMS256.txt. */
    sha256: "cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8",
  },
  firecracker: {
    version: "1.18.0",
    /** firecracker-v<version>-x86_64.tgz; the release's own SHA256SUMS is checked too. */
    sha256: "1ac8eec866dd5eea14efecf6323e22b23eea24054545338a5b34bc5bca6623cd",
  },
} as const;

/** Host paths. The Firecracker state dir is short: jail socket paths must fit in 107 bytes. */
export const HOST_PATHS = {
  stateMount: "/srv/sb",
  controlPlaneState: "/srv/sb/state",
  firecrackerState: "/srv/sb/fc",
  images: "/srv/sb/images",
  app: "/opt/sb/app",
  config: "/etc/sb/sb.config.json",
  log: "/var/log/sb/control-plane.log",
  /** Where the egress broker appends its audit log (`<stateDir>/egress/egress-audit.jsonl`). */
  auditLog: "/srv/sb/state/egress/egress-audit.jsonl",
} as const;

/** Object keys in the artifact bucket (`docs/aws.md`, "Upload images"). */
export const ARTIFACT_KEYS = {
  controlPlane: "control-plane/sb.tgz",
  imagesPrefix: "images/",
  manifest: "images/manifest.json",
  hostConfig: "config/sb.config.json",
  /** With `host.ssmDocuments: false`: the bootstrap and its env (`pnpm emit-bootstrap`). */
  bootstrapScript: "config/bootstrap.sh",
  bootstrapEnv: "config/bootstrap.env",
} as const;
