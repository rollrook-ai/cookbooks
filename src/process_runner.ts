import { spawn } from "node:child_process";
import { CookbooksError } from "./errors.js";

/** What a finished child process left behind. */
export interface ProcessResult {
    /** The exit code; a process killed by a signal reports -1. */
    exit_code: number;
    /** Everything written to standard output, empty when it was forwarded. */
    stdout: string;
    /** Everything written to standard error, empty when it was forwarded. */
    stderr: string;
}

/** The options of one child process run. */
export interface ProcessRunOptions {
    /** The program to start, looked up on PATH. */
    command: string;
    /** Its arguments. */
    list_args: readonly string[];
    /** The directory it runs in. */
    cwd: string;
    /** Its environment. */
    env: NodeJS.ProcessEnv;
    /** Send the child's output to this process's standard error instead of capturing it. */
    do_forward_output?: boolean;
}

/** A program could not be started at all. */
export class ProcessStartError extends CookbooksError {
    /**
     * @param command - the program that failed to start
     * @param cause - the spawn failure
     */
    constructor(command: string, cause: unknown) {
        super(`cannot start ${command}`, { code: "process", cause });
    }
}

/** Runs programs without a shell and hands back their output. */
export class ProcessRunner {
    /** The exit code reported for a child that a signal ended. */
    static readonly EXIT_CODE_SIGNALLED = -1;

    /**
     * Run a program to completion.
     *
     * @param options - the program, its arguments, directory and environment
     * @returns its exit code and captured output
     * @throws ProcessStartError when the program cannot be started
     */
    static run(options: ProcessRunOptions): Promise<ProcessResult> {
        return new Promise((resolve, reject) => {
            const child = spawn(options.command, [...options.list_args], {
                cwd: options.cwd,
                env: options.env,
                stdio: options.do_forward_output ? ["ignore", 2, 2] : ["ignore", "pipe", "pipe"],
            });
            const list_stdout: Buffer[] = [];
            const list_stderr: Buffer[] = [];
            child.stdout?.on("data", (chunk: Buffer) => list_stdout.push(chunk));
            child.stderr?.on("data", (chunk: Buffer) => list_stderr.push(chunk));
            child.on("error", (err: unknown) => reject(new ProcessStartError(options.command, err)));
            child.on("close", (code: number | null) => {
                resolve({
                    exit_code: code ?? ProcessRunner.EXIT_CODE_SIGNALLED,
                    stdout: Buffer.concat(list_stdout).toString("utf8"),
                    stderr: Buffer.concat(list_stderr).toString("utf8"),
                });
            });
        });
    }
}
