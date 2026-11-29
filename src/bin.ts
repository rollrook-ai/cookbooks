#!/usr/bin/env node
import os from "node:os";
import { Cli } from "./cli.js";

/** Run the command line for this process and exit with its code. */
async function main(): Promise<void> {
    const cli = new Cli({
        list_argv: process.argv.slice(2),
        cwd: process.cwd(),
        home: os.homedir(),
        env: process.env,
        stdout: process.stdout,
        stderr: process.stderr,
    });
    process.exitCode = await cli.run();
}

await main();
