#!/usr/bin/env bun
import { runWebUiCli } from "./cli";

process.exitCode = await runWebUiCli(process.argv.slice(2));
