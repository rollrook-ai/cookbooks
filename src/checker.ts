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

/** A skill folder a cookbook's own modules declare. */
export interface CookbookSkill {
    /** The folder, from the cookbook root. */
    folder: string;
    /** The skill's name: its SKILL.md `name`, else the folder's last name. */
    name: string;
}

/** The skills a cookbook declares, or that no checker could read them. */
export type CookbookSkillsResult =
    | { status: "ok"; checker: string; list_skills: CookbookSkill[] }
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

    /**
     * Read the skill folders a cookbook's own modules declare, each once, in the order first
     * declared.
     *
     * @param dir - the cookbook's root
     * @returns the skills, or `unavailable` with the reason
     */
    skills(dir: string): Promise<CookbookSkillsResult>;
}

/** Runs `runa-cc check --format json <dir>` and `runa-cc outline <dir>` from PATH. */
export class RunaCcCliChecker implements RunaChecker {
    /** The compiler's command name. */
    static readonly COMMAND = "runa-cc";
    private static readonly _DIAGNOSTICS_FORMAT = "runa-cc-diagnostics";
    private static readonly _OUTLINE_FORMAT = "runa-cc-outline";
    /** The outline version of a cookbook, whose top-level `skills` lists the folders its modules declare. */
    private static readonly _OUTLINE_VERSION_COOKBOOK = 4;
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
        const run = await this._run({ dir, list_args: ["check", "--format", "json", dir] });
        if (run.status === "unavailable") {
            return run;
        }
        const list_diagnostics = RunaCcCliChecker._parse(run.stdout);
        if (
            list_diagnostics === undefined
            || (run.exit_code !== RunaCcCliChecker._EXIT_OK && run.exit_code !== RunaCcCliChecker._EXIT_REFUSED)
        ) {
            return {
                status: "unavailable",
                checker: run.checker,
                reason: `this runa-cc cannot check a cookbook directory yet (${run.detail})`,
            };
        }
        return {
            status: run.exit_code === RunaCcCliChecker._EXIT_OK ? "ok" : "refused",
            checker: run.checker,
            list_diagnostics,
        };
    }

    /** @inheritDoc */
    async skills(dir: string): Promise<CookbookSkillsResult> {
        const run = await this._run({ dir, list_args: ["outline", dir] });
        if (run.status === "unavailable") {
            return run;
        }
        const document = RunaCcCliChecker._json(run.stdout);
        const is_outline = document?.["format"] === RunaCcCliChecker._OUTLINE_FORMAT;
        const version = document?.["version"];
        if (is_outline && version !== RunaCcCliChecker._OUTLINE_VERSION_COOKBOOK) {
            return {
                status: "unavailable",
                checker: run.checker,
                reason: `this runa-cc writes outline version ${JSON.stringify(version) ?? "none"}, `
                    + `and cookbooks reads version ${RunaCcCliChecker._OUTLINE_VERSION_COOKBOOK}`,
            };
        }
        if (is_outline && run.exit_code === RunaCcCliChecker._EXIT_REFUSED) {
            return {
                status: "unavailable",
                checker: run.checker,
                reason: "runa-cc refused the cookbook; run cookbooks check for its faults",
            };
        }
        const list_skills = document === undefined || run.exit_code !== RunaCcCliChecker._EXIT_OK
            ? undefined
            : RunaCcCliChecker._parse_skills(document);
        if (list_skills === undefined) {
            return {
                status: "unavailable",
                checker: run.checker,
                reason: `this runa-cc does not list a cookbook's skills (${run.detail})`,
            };
        }
        return {
            status: "ok",
            checker: run.checker,
            list_skills,
        };
    }

    private async _run(options: { dir: string; list_args: string[] }): Promise<
        | { status: "ran"; checker: string; exit_code: number; stdout: string; detail: string }
        | { status: "unavailable"; checker: string; reason: string }
    > {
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
                list_args: options.list_args,
                cwd: options.dir,
                env: this._env,
            });
        } catch (err: unknown) {
            if (err instanceof ProcessStartError) {
                return { status: "unavailable", checker: executable, reason: err.message };
            }
            throw err;
        }
        const detail = (result.stderr.trim() || result.stdout.trim()).split("\n")[0] ?? "";
        return {
            status: "ran",
            checker: executable,
            exit_code: result.exit_code,
            stdout: result.stdout,
            detail: detail || `exit ${result.exit_code}`,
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
        const document = RunaCcCliChecker._json(stdout);
        const list_values = document?.["diagnostics"];
        if (
            document === undefined
            || document["format"] !== RunaCcCliChecker._DIAGNOSTICS_FORMAT
            || !Array.isArray(list_values)
        ) {
            return undefined;
        }
        const default_file = typeof document["file"] === "string" ? document["file"] : undefined;
        return list_values.map((value: unknown) => RunaCcCliChecker._diagnostic({ value, default_file }));
    }

    /** The skills of a cookbook's outline, or undefined when it is not one that lists them. */
    private static _parse_skills(document: Record<string, unknown>): CookbookSkill[] | undefined {
        const list_values = document["skills"];
        if (
            document["format"] !== RunaCcCliChecker._OUTLINE_FORMAT
            || !Array.isArray(list_values)
        ) {
            return undefined;
        }
        const map_skills = new Map<string, CookbookSkill>();
        for (const value of list_values) {
            const map_skill = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
            const folder = map_skill["path"];
            const name = map_skill["name"];
            if (typeof folder === "string" && typeof name === "string" && !map_skills.has(folder)) {
                map_skills.set(folder, { folder, name });
            }
        }
        return [...map_skills.values()];
    }

    private static _json(stdout: string): Record<string, unknown> | undefined {
        try {
            const document: unknown = JSON.parse(stdout);
            return typeof document === "object" && document !== null && !Array.isArray(document)
                ? document as Record<string, unknown>
                : undefined;
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                return undefined;
            }
            throw err;
        }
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
