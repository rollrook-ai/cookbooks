import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Cli } from "../src/cli.js";
import type { CheckResult, CookbookSkill, CookbookSkillsResult, RunaChecker } from "../src/checker.js";
import { Manifest } from "../src/manifest.js";
import { SkillFolder, type SkillsRunner } from "../src/skills_runner.js";

/** One call the recording skills runner received. */
export interface SkillsCall {
    action: "add" | "remove";
    folder: string | undefined;
    list_names: string[];
    is_global: boolean;
    cwd: string;
}

/** A skills runner that records its calls instead of running `npx skills`. */
export class RecordingSkillsRunner implements SkillsRunner {
    readonly list_calls: SkillsCall[] = [];

    async add(options: { folder: string; is_global: boolean; cwd: string }): Promise<void> {
        this.list_calls.push({ action: "add", folder: options.folder, list_names: [], is_global: options.is_global, cwd: options.cwd });
    }

    async remove(options: { list_names: readonly string[]; is_global: boolean; cwd: string }): Promise<void> {
        this.list_calls.push({
            action: "remove",
            folder: undefined,
            list_names: [...options.list_names],
            is_global: options.is_global,
            cwd: options.cwd,
        });
    }

    /** The folders passed to add, in order. */
    get list_added_folders(): string[] {
        return this.list_calls.filter((call) => call.action === "add").map((call) => call.folder ?? "");
    }

    /** The names passed to remove, flattened. */
    get list_removed_names(): string[] {
        return this.list_calls.filter((call) => call.action === "remove").flatMap((call) => call.list_names);
    }

    clear(): void {
        this.list_calls.length = 0;
    }
}

/**
 * A checker standing in for runa-cc: every check passes, and a cookbook's skills are the folders set
 * for its name, each named as runa-cc names it, by its SKILL.md `name`, else its folder's.
 */
export class FakeRunaChecker implements RunaChecker {
    /** The skill folders each cookbook's modules reference, by cookbook name. */
    readonly map_folders = new Map<string, string[]>();

    async check(): Promise<CheckResult> {
        return { status: "ok", checker: "fake-runa-cc", list_diagnostics: [] };
    }

    async skills(dir: string): Promise<CookbookSkillsResult> {
        return {
            status: "ok",
            checker: "fake-runa-cc",
            list_skills: (this.map_folders.get(Manifest.read(dir).name) ?? []).map((folder): CookbookSkill => ({
                folder,
                name: SkillFolder.installed_name(path.join(dir, folder)),
            })),
        };
    }

    /** Say which skill folders a cookbook's modules reference. */
    reference(name: string, ...list_folders: string[]): void {
        this.map_folders.set(name, list_folders);
    }
}

/** What one command line run printed and returned. */
export interface CliRun {
    exit_code: number;
    stdout: string;
    stderr: string;
    json: Record<string, unknown>;
}

/** A sandbox: a temporary tree with a fake home, a project, bare repositories and a git environment of its own. */
export class Fixture {
    readonly root: string;
    readonly home: string;
    readonly project: string;
    readonly repos: string;
    readonly work: string;
    readonly env: NodeJS.ProcessEnv;
    readonly skills_runner = new RecordingSkillsRunner();
    readonly checker = new FakeRunaChecker();

    constructor() {
        this.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cookbooks-test-")));
        this.home = path.join(this.root, "home");
        this.project = path.join(this.root, "project");
        this.repos = path.join(this.root, "repos");
        this.work = path.join(this.root, "work");
        for (const dir of [this.home, this.project, this.repos, this.work]) {
            fs.mkdirSync(dir, { recursive: true });
        }
        const global_config = path.join(this.root, "gitconfig");
        fs.writeFileSync(global_config, "");
        this.env = {
            PATH: process.env["PATH"] ?? "",
            HOME: this.home,
            GIT_CONFIG_GLOBAL: global_config,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.invalid",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.invalid",
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_0: "protocol.file.allow",
            GIT_CONFIG_VALUE_0: "always",
            GIT_CONFIG_KEY_1: "init.defaultBranch",
            GIT_CONFIG_VALUE_1: "main",
            COOKBOOKS_GITHUB_BASE: `file://${this.repos}`,
        };
    }

    dispose(): void {
        fs.rmSync(this.root, { recursive: true, force: true });
    }

    git(cwd: string, ...list_args: string[]): string {
        return execFileSync("git", list_args, { cwd, env: this.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    }

    write_files(dir: string, map_files: Record<string, string>): void {
        for (const [relative, content] of Object.entries(map_files)) {
            const file = path.join(dir, relative);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, content);
        }
    }

    /** Create a repository with a work tree under work/<name> and a bare clone at repos/<owner>/<name>.git. */
    make_repo(options: { owner?: string; name: string; map_files: Record<string, string> }): { work: string; url: string } {
        const work = path.join(this.work, options.name);
        fs.mkdirSync(work, { recursive: true });
        this.git(work, "init", "--quiet");
        this.write_files(work, options.map_files);
        this.git(work, "add", "-A");
        this.git(work, "commit", "--quiet", "-m", "initial");
        const bare = path.join(this.repos, options.owner ?? "owner", `${options.name}.git`);
        fs.mkdirSync(path.dirname(bare), { recursive: true });
        this.git(this.root, "clone", "--quiet", "--bare", work, bare);
        this.git(work, "remote", "add", "origin", bare);
        return { work, url: `file://${bare}` };
    }

    /** A skill repository and a cookbook repository that pins it as a submodule under skills/. */
    make_cookbook_with_submodule(options: { name: string }): { cookbook_work: string; skill_work: string; cookbook_url: string; skill_url: string } {
        const skill = this.make_repo({
            name: "toolkit",
            map_files: {
                "skills/probe/SKILL.md": skill_text("probe"),
                "README.md": "toolkit\n",
            },
        });
        const cookbook = this.make_repo({
            name: options.name,
            map_files: {
                "cookbook.toml": manifest_text({ name: options.name }),
                "main.runa": MAIN_RUNA,
            },
        });
        this.checker.reference(options.name, "skills/toolkit/skills/probe");
        this.git(cookbook.work, "submodule", "add", "--quiet", skill.url, "skills/toolkit");
        this.git(cookbook.work, "commit", "--quiet", "-m", "pin toolkit");
        this.git(cookbook.work, "push", "--quiet", "origin", "HEAD:main");
        return { cookbook_work: cookbook.work, skill_work: skill.work, cookbook_url: cookbook.url, skill_url: skill.url };
    }

    /** Commit files in a work tree and push to its bare repository. */
    commit_and_push(options: { work: string; map_files: Record<string, string>; message?: string }): string {
        this.write_files(options.work, options.map_files);
        this.git(options.work, "add", "-A");
        this.git(options.work, "commit", "--quiet", "-m", options.message ?? "change");
        this.git(options.work, "push", "--quiet", "origin", "HEAD:main");
        return this.git(options.work, "rev-parse", "HEAD");
    }

    tag_and_push(options: { work: string; tag: string }): string {
        this.git(options.work, "tag", options.tag);
        this.git(options.work, "push", "--quiet", "origin", options.tag);
        return this.git(options.work, "rev-parse", "HEAD");
    }

    async run(list_argv: string[], options: { cwd?: string; checker?: RunaChecker } = {}): Promise<CliRun> {
        let stdout = "";
        let stderr = "";
        const cli = new Cli({
            list_argv,
            cwd: options.cwd ?? this.project,
            home: this.home,
            env: this.env,
            stdout: { write: (text: string) => { stdout += text; } },
            stderr: { write: (text: string) => { stderr += text; } },
            skills_runner: this.skills_runner,
            checker: options.checker ?? this.checker,
        });
        const exit_code = await cli.run();
        let json: Record<string, unknown> = {};
        if (list_argv.includes("--json")) {
            json = JSON.parse(stdout) as Record<string, unknown>;
        }
        return { exit_code, stdout, stderr, json };
    }

    read_lock(file: string): { version: number; cookbooks: Record<string, Record<string, unknown>> } {
        return JSON.parse(fs.readFileSync(file, "utf8")) as { version: number; cookbooks: Record<string, Record<string, unknown>> };
    }

    get project_lock(): string {
        return path.join(this.project, "cookbooks-lock.json");
    }

    get global_lock(): string {
        return path.join(this.home, ".cookbooks", "cookbooks-lock.json");
    }
}

/** A cookbook.toml's text. */
export function manifest_text(options: {
    name: string;
    version?: string;
    dependencies?: string[];
}): string {
    return [
        "[cookbook]",
        `name = "${options.name}"`,
        `version = "${options.version ?? "0.1.0"}"`,
        `description = "The ${options.name} cookbook."`,
        "",
        "[dependencies]",
        ...(options.dependencies ?? []),
        "",
    ].join("\n");
}

/** A SKILL.md's text. */
export function skill_text(name: string): string {
    return `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n# ${name}\n`;
}

/** A main.runa that checks clean. */
export const MAIN_RUNA = "from runa import Do, Start\n\n\ndef main() -> None:\n    Do(\"Work.\")\n\n\nStart(main)\n";
