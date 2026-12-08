/**
 * AWS principal ARNs, as `sts:GetCallerIdentity` reports them, and the
 * allowlist they are checked against.
 *
 * Allowlist entries (config `api.auth.allow`), no wildcards:
 * - `arn:aws:iam::<account>:user/<path/>name`: that IAM user;
 * - `arn:aws:iam::<account>:role/<path/>Name`: every assumed-role session of
 *   that role. STS reports sessions as `assumed-role/Name/session` without
 *   the role's path, so the path is ignored when matching (role names are
 *   unique within an account regardless of path);
 * - `arn:aws:sts::<account>:assumed-role/Name/session`: one session only.
 *
 * The account root (`arn:aws:iam::<account>:root`) is never accepted.
 */
import { createHash, timingSafeEqual } from "node:crypto";

const PARTITION = "aws(?:-cn|-us-gov|-iso(?:-[a-z])?)?";
const ACCOUNT = "\\d{12}";
/** IAM name characters (users, roles, paths) and STS session-name characters. */
const NAME = "[\\w+=,.@-]+";
const PATH = `(?:${NAME}/)*`;

const CALLER = new RegExp(
  `^arn:(${PARTITION}):(?:iam::(${ACCOUNT}):user/(${PATH}${NAME})|sts::(${ACCOUNT}):assumed-role/(${NAME})/(${NAME}))$`,
);
const ENTRY = new RegExp(
  `^arn:(${PARTITION}):(?:iam::(${ACCOUNT}):(user|role)/${PATH}(${NAME})|sts::(${ACCOUNT}):assumed-role/(${NAME})/(${NAME}))$`,
);

/** A verified caller identity. */
export type Caller =
  | { kind: "user"; arn: string; partition: string; account: string }
  | {
      kind: "assumed-role";
      arn: string;
      partition: string;
      account: string;
      role: string;
      session: string;
    };

/** Parses a GetCallerIdentity ARN; `undefined` for anything else (root, federated users, junk). */
export function parseCallerArn(arn: string): Caller | undefined {
  const m = CALLER.exec(arn);
  if (!m) return undefined;
  const partition = m[1] as string;
  if (m[2]) return { kind: "user", arn, partition, account: m[2] };
  return {
    kind: "assumed-role",
    arn,
    partition,
    account: m[4] as string,
    role: m[5] as string,
    session: m[6] as string,
  };
}

/**
 * The principal id for a caller: its own ARN (the user, or the exact
 * assumed-role session), or with `bindTo: "role"` the role it acts as
 * (`arn:...:iam::<account>:role/Name`).
 */
export function principalIdOf(caller: Caller, bindTo: "session" | "role"): string {
  return bindTo === "role" ? roleArnOf(caller) : caller.arn;
}

/** The role a caller acts as (`arn:...:iam::<account>:role/Name`), or the user ARN. */
export function roleArnOf(caller: Caller): string {
  return caller.kind === "user"
    ? caller.arn
    : `arn:${caller.partition}:iam::${caller.account}:role/${caller.role}`;
}

/** Throws unless `entry` is a valid allowlist entry. */
export function validateAllowEntry(entry: string): void {
  if (!ENTRY.test(entry)) {
    throw new Error(
      `not an allowed principal ARN: ${entry} (use an IAM user, an IAM role, or one assumed-role session; no wildcards, never root)`,
    );
  }
}

/**
 * The canonical strings a caller matches. An entry for a role matches by
 * account and role name; users and sessions match exactly.
 */
function matchKeys(caller: Caller): string[] {
  if (caller.kind === "user") return [`user:${caller.arn}`];
  return [`role:${caller.partition}:${caller.account}:${caller.role}`, `session:${caller.arn}`];
}

function entryKey(entry: string): string {
  const m = ENTRY.exec(entry);
  if (!m) throw new Error(`invalid allowlist entry ${entry}`);
  const partition = m[1] as string;
  if (m[3] === "user") return `user:${entry}`;
  if (m[3] === "role") return `role:${partition}:${m[2]}:${m[4]}`;
  return `session:${entry}`;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Equality on SHA-256 digests in constant time, whatever the inputs' lengths. */
export function constantTimeEquals(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/** A fixed set of allowed principals. */
export class PrincipalAllowlist {
  private readonly keys: Buffer[];

  constructor(entries: readonly string[]) {
    if (entries.length === 0) throw new Error("the principal allowlist is empty");
    for (const entry of entries) validateAllowEntry(entry);
    this.keys = entries.map((entry) => digest(entryKey(entry)));
  }

  /** Checks every entry against every key of the caller, so timing does not reveal which matched. */
  allows(caller: Caller): boolean {
    return this.match(caller) !== undefined;
  }

  /**
   * Which kind of entry admitted the caller: its own user or session ARN
   * (`exact`), or its role (`role`). `undefined` if none.
   */
  match(caller: Caller): "exact" | "role" | undefined {
    let exact = false;
    let role = false;
    for (const key of matchKeys(caller)) {
      const d = digest(key);
      let hit = false;
      for (const entry of this.keys) hit = timingSafeEqual(d, entry) || hit;
      if (key.startsWith("role:")) role = hit || role;
      else exact = hit || exact;
    }
    return exact ? "exact" : role ? "role" : undefined;
  }
}
