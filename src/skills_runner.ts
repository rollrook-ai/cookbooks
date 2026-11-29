import fs from "node:fs";
import path from "node:path";
import { SkillsError } from "./errors.js";
import { ProcessRunner } from "./process_runner.js";

/** Installs and removes agent skills; `npx skills` in use, a recorder in tests. */
export interface SkillsRunner {
    /**
     * Install the skill in a folder for the agents cookbooks serves.
     *
     * @param options - the skill's absolute folder, the scope and the directory to run in
     * @throws SkillsError when the install fails
     */
    add(options: { folder: string; is_global: boolean; cwd: string }): Promise<void>;

    /**
     * Remove installed skills by name.
     *
     * @param options - the installed names, the scope and the directory to run in
     * @throws SkillsError when the removal fails
     */
    remove(options: { list_names: readonly string[]; is_global: boolean; cwd: string }): Promise<void>;
}

/** Runs `npx -y skills add|remove`, its output sent to standard error so `--json` output stays clean. */
export class NpxSkillsRunner implements SkillsRunner {
    /** The agents every skill is installed for, as `npx skills --agent` names them. */
    static readonly LIST_AGENTS: readonly string[] = ["claude-code", "codex"];
    private static readonly _PACKAGE = "skills";

    private readonly _env: NodeJS.ProcessEnv;

    /** @param env - the environment `npx` runs in */
    constructor(env: NodeJS.ProcessEnv) {
        this._env = env;
    }

    /**
     * The arguments after `npx` that install one skill folder.
     *
     * @param options - the folder and the scope
     * @returns `-y skills add <folder> --agent claude-code --agent codex --yes [--global]`
     */
    static add_args(options: { folder: string; is_global: boolean }): string[] {
        return [
            "-y",
            NpxSkillsRunner._PACKAGE,
            "add",
            options.folder,
            ...NpxSkillsRunner.LIST_AGENTS.flatMap((agent) => ["--agent", agent]),
            "--yes",
            ...(options.is_global ? ["--global"] : []),
        ];
    }

    /**
     * The arguments after `npx` that remove skills by name from every agent.
     *
     * @param options - the installed names and the scope
     * @returns `-y skills remove <names...> --yes [--global]`
     */
    static remove_args(options: { list_names: readonly string[]; is_global: boolean }): string[] {
        return [
            "-y",
            NpxSkillsRunner._PACKAGE,
            "remove",
            ...options.list_names,
            "--yes",
            ...(options.is_global ? ["--global"] : []),
        ];
    }

    /** @inheritDoc */
    async add(options: { folder: string; is_global: boolean; cwd: string }): Promise<void> {
        await this._npx({
            list_args: NpxSkillsRunner.add_args(options),
            cwd: options.cwd,
        });
    }

    /** @inheritDoc */
    async remove(options: { list_names: readonly string[]; is_global: boolean; cwd: string }): Promise<void> {
        if (options.list_names.length === 0) {
            return;
        }
        await this._npx({
            list_args: NpxSkillsRunner.remove_args(options),
            cwd: options.cwd,
        });
    }

    private async _npx(options: { list_args: string[]; cwd: string }): Promise<void> {
        fs.mkdirSync(options.cwd, { recursive: true });
        const result = await ProcessRunner.run({
            command: "npx",
            list_args: options.list_args,
            cwd: options.cwd,
            env: this._env,
            do_forward_output: true,
        });
        if (result.exit_code !== 0) {
            throw new SkillsError(`npx ${options.list_args.join(" ")} exited with ${result.exit_code}`);
        }
    }
}

/** A skill folder: a directory with a SKILL.md. */
export class SkillFolder {
    /** The file that makes a directory a skill. */
    static readonly SKILL_FILE = "SKILL.md";
    private static readonly _PATTERN_FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
    private static readonly _PATTERN_NAME_LINE = /^name:\s*(.+?)\s*$/m;

    /**
     * Whether a directory holds a SKILL.md.
     *
     * @param folder - the directory
     * @returns true when it is a skill
     */
    static is_skill(folder: string): boolean {
        return fs.existsSync(path.join(folder, SkillFolder.SKILL_FILE));
    }

    /**
     * The name a skill installs under: its SKILL.md frontmatter `name`, else the folder's name.
     *
     * @param folder - the skill's directory
     * @returns the name
     */
    static installed_name(folder: string): string {
        const fallback = path.basename(folder);
        const file = path.join(folder, SkillFolder.SKILL_FILE);
        if (!fs.existsSync(file)) {
            return fallback;
        }
        const frontmatter = SkillFolder._PATTERN_FRONTMATTER.exec(fs.readFileSync(file, "utf8"));
        const name_line = frontmatter === null ? null : SkillFolder._PATTERN_NAME_LINE.exec(frontmatter[1] ?? "");
        const name = (name_line?.[1] ?? "").replace(/^["']|["']$/g, "");
        return name === "" ? fallback : name;
    }
}
