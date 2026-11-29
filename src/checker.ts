import fs from "node:fs";
import path from "node:path";
import { ProcessRunner, ProcessStartError } from "./process_runner.js";

/** One fault or warning the compiler reported, as runa-cc's diagnostics JSON writes it. */
export interface CheckDiagnostic {
    /** The diagnostic's code, such as `RL0014`. */
    code: string;
    /** `error` or `warning`. */
    severity: string;
    /** What is wrong. */
    message: string;
    /** The file it is in, from the cookbook root; undefined when the compiler did not say. */
    file: string | undefined;
    /** Its line, 1-based, when the compiler gave a span. */
    line: number | undefined;
    /** Its column, 1-based, when the compiler gave a span. */
    column: number | undefined;
}

/** What a compile check found: a verdict, or that no checker could read the cookbook. */
export type CheckResult =
    | { status: "ok" | "refused"; checker: string; list_diagnostics: CheckDiagnostic[] }
    | { status: "unavailable"; checker: string; reason: string };

/**
 * Compile-checks a cookbook directory. runa-cc on PATH today; a bundled WebAssembly runa-cc,
 * taking the cookbook as JSON, can implement this later.
 */
export interface RunaChecker {
    /**
     * Check every module of a cookbook.
     *
     * @param dir - the cookbook's root
     * @returns the verdict, or `unavailable` with the reason
     */
    check(dir: string): Promise<CheckResult>;
}

/** Runs `runa-cc check --format json <dir>` from PATH. */
export class RunaCcCliChecker implements RunaChecker {
    /** The compiler's command name. */
    static readonly COMMAND = "runa-cc";
    private static readonly _DIAGNOSTICS_FORMAT = "runa-cc-diagnostics";
    private static readonly _EXIT_OK = 0;
    private static readonly _EXIT_REFUSED = 1;

    private readonly _env: NodeJS.ProcessEnv;

    /** @param env - the environment whose PATH is searched and in which runa-cc runs */
    constructor(env: NodeJS.ProcessEnv) {
        this._env = env;
    }

    /**
     * The runa-cc executable on PATH.
     *
     * @returns its absolute path, or undefined when PATH holds none
     */
    find(): string | undefined {
        const list_dirs = (this._env["PATH"] ?? "").split(path.delimiter).filter((dir) => dir !== "");
        for (const dir of list_dirs) {
            const candidate = path.join(dir, RunaCcCliChecker.COMMAND);
            if (RunaCcCliChecker._is_executable(candidate)) {
                return candidate;
            }
        }
        return undefined;
    }

    /** @inheritDoc */
    async check(dir: string): Promise<CheckResult> {
        const executable = this.find();
        if (executable === undefined) {
            return {
                status: "unavailable",
                checker: RunaCcCliChecker.COMMAND,
                reason: "runa-cc is not on PATH",
            };
        }
        let result = { exit_code: 0, stdout: "", stderr: "" };
        try {
            result = await ProcessRunner.run({
                command: executable,
                list_args: ["check", "--format", "json", dir],
                cwd: dir,
                env: this._env,
            });
        } catch (err: unknown) {
            if (err instanceof ProcessStartError) {
                return { status: "unavailable", checker: executable, reason: err.message };
            }
            throw err;
        }
        const list_diagnostics = RunaCcCliChecker._parse(result.stdout);
        if (
            list_diagnostics === undefined
            || (result.exit_code !== RunaCcCliChecker._EXIT_OK && result.exit_code !== RunaCcCliChecker._EXIT_REFUSED)
        ) {
            const detail = (result.stderr.trim() || result.stdout.trim()).split("\n")[0] ?? "";
            return {
                status: "unavailable",
                checker: executable,
                reason: `this runa-cc cannot check a cookbook directory yet (${detail || `exit ${result.exit_code}`})`,
            };
        }
        return {
            status: result.exit_code === RunaCcCliChecker._EXIT_OK ? "ok" : "refused",
            checker: executable,
            list_diagnostics,
        };
    }

    private static _is_executable(file: string): boolean {
        try {
            fs.accessSync(file, fs.constants.X_OK);
            return fs.statSync(file).isFile();
        } catch (err: unknown) {
            if (err instanceof Error && "code" in err) {
                return false;
            }
            throw err;
        }
    }

    private static _parse(stdout: string): CheckDiagnostic[] | undefined {
        let document: unknown = undefined;
        try {
            document = JSON.parse(stdout);
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                return undefined;
            }
            throw err;
        }
        if (
            typeof document !== "object"
            || document === null
            || !("format" in document)
            || document.format !== RunaCcCliChecker._DIAGNOSTICS_FORMAT
            || !("diagnostics" in document)
            || !Array.isArray(document.diagnostics)
        ) {
            return undefined;
        }
        const default_file = "file" in document && typeof document.file === "string" ? document.file : undefined;
        return document.diagnostics.map((value: unknown) => RunaCcCliChecker._diagnostic({ value, default_file }));
    }

    private static _diagnostic(options: { value: unknown; default_file: string | undefined }): CheckDiagnostic {
        const map_record = typeof options.value === "object" && options.value !== null
            ? options.value as Record<string, unknown>
            : {};
        const span = map_record["span"];
        const start = typeof span === "object" && span !== null && "start" in span ? span.start : undefined;
        const map_start = typeof start === "object" && start !== null ? start as Record<string, unknown> : {};
        const text = (value: unknown): string => (typeof value === "string" ? value : "");
        const number = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
        return {
            code: text(map_record["code"]),
            severity: text(map_record["severity"]),
            message: text(map_record["message"]),
            file: typeof map_record["file"] === "string" ? map_record["file"] : options.default_file,
            line: number(map_start["line"]),
            column: number(map_start["column"]),
        };
    }
}
