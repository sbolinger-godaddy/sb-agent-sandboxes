#!/usr/bin/env node
/**
 * The CDK app. Needs an infra config:
 *
 *   cdk synth  -c config=config/example.json                  # placeholders, CI
 *   cdk deploy -c config=config/prod.local.json -c deploy=true --all
 *
 * With `deploy=true` the config must hold no placeholder value.
 */
import { App } from "aws-cdk-lib";
import { buildApp } from "../src/app.js";
import { loadInfraConfig } from "../src/config.js";

const app = new App();
const path = app.node.tryGetContext("config") as string | undefined;
const deploy = String(app.node.tryGetContext("deploy")) === "true";
buildApp(loadInfraConfig(path, { deploy }), app);
