/**
 * CDK feature flags, set in code so the tests, `cdk synth` and
 * `emit-policies` build the same templates and policy documents.
 */
export const FEATURE_FLAGS = {
  "@aws-cdk/aws-ec2:restrictDefaultSecurityGroup": true,
  "@aws-cdk/aws-iam:minimizePolicies": true,
  "@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy": true,
  "@aws-cdk/core:enablePartitionLiterals": true,
  "@aws-cdk/core:defaultCrossStackReferences": "strong",
};
