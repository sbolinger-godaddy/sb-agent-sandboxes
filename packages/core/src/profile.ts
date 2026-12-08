import { z } from "zod";

/** Lowercase identifier used for profile and policy names. */
export const ResourceNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "must be lowercase letters, digits and dashes");

/**
 * Operator-defined description of a sandbox: what it runs and how big it is.
 *
 * Profiles are operator configuration, never agent input. They deliberately
 * have no field for environment variables or secrets: credentials reach the
 * outside world only through the egress broker (see `egress-policy.ts`).
 */
export const SandboxProfileSchema = z.object({
  name: ResourceNameSchema,
  /**
   * Substrate-specific image reference: a container image for Docker, a
   * snapshot or rootfs identifier for Firecracker.
   */
  image: z.string().min(1).max(512),
  /** Virtual CPUs. Fractional values are allowed where the substrate supports them. */
  cpu: z.number().positive().max(64).default(2),
  memoryMb: z.number().int().min(256).max(262_144).default(4096),
  /** Name of the `EgressPolicy` governing this sandbox's outbound traffic. */
  egressPolicy: ResourceNameSchema,
  /**
   * Seconds without agent or operator activity before the sandbox is
   * paused. Overrides the control plane's `idle.timeoutSeconds` for this
   * profile; absent means use that.
   */
  idleTimeoutSeconds: z.number().int().positive().optional(),
});

export type SandboxProfile = z.infer<typeof SandboxProfileSchema>;
/** Profile as written in config, before defaults are applied. */
export type SandboxProfileInput = z.input<typeof SandboxProfileSchema>;
