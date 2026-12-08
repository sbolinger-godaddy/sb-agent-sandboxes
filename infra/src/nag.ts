/**
 * cdk-nag (v3) on CDK's validation framework: the AwsSolutions pack runs on
 * every synth, and each finding we accept is acknowledged on the construct
 * that causes it, with the reason inline (`acknowledge`). An unacknowledged
 * finding fails `cdk synth` and the tests.
 */
import { Validations } from "aws-cdk-lib";
import type { IConstruct } from "constructs";

/**
 * Acknowledges cdk-nag findings on `scope` and everything under it.
 * `id` is a rule (`AwsSolutions-IAM5`) or one finding of it
 * (`AwsSolutions-IAM5[Resource::*]`); prefer the narrow form.
 */
export function acknowledge(scope: IConstruct, findings: { id: string; reason: string }[]): void {
  for (const finding of findings) Validations.of(scope).acknowledge(finding);
}
