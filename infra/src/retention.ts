import type { RetentionDays } from "aws-cdk-lib/aws-logs";

/** A day count from config as CDK's enum (the config schema accepts only valid values). */
export function retention(days: number): RetentionDays {
  return days as RetentionDays;
}
