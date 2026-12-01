import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { type CheckResult, type RunaChecker, RunaCcCliChecker } from "./checker.js";
import { CookbookSkills } from "./cookbook_skills.js";
import { CookbooksError, ManifestError, NotFoundError, UsageError } from "./errors.js";
import { Git } from "./git.js";
import { type GitHubAuth, GitHubAuthFinder, GitHubClient, Publisher } from "./github.js";
import { type InstallOutcome, Installer } from "./installer.js";
import { type LockEntry, LockFile } from "./lock.js";
import { type CookbookManifest, Manifest } from "./manifest.js";
import { Scaffold } from "./scaffold.js";
import { Scope, type ScopeKind } from "./scope.js";
import { NpxSkillsRunner, SkillFolder, type SkillsRunner } from "./skills_runner.js";
import { SourceParser } from "./source.js";
import { Templates } from "./template.js";

/** Somewhere text is written: a process stream, or a buffer in tests. */
export interface TextSink {
    /**
     * Write text as given.
     *
     * @param text - the text
     */
    write(text: string): unknown;
}

/** Everything the command line runs against, injectable for tests. */
export interface CliOptions {
    /** The arguments after the program name. */
    list_argv: readonly string[];
    /** The working directory: the project, and where relative paths start. */
    cwd: string;
    /** The home directory, root of the global scope. */
    home: string;
    /** The environment git, npx and runa-cc run in. */
    env: NodeJS.ProcessEnv;
    /** Standard output. */
    stdout: TextSink;
    /** Standard error. */
    stderr: TextSink;
    /** Installs skills; `npx skills` when undefined. */
    skills_runner?: SkillsRunner;
    /** Compile-checks cookbooks; runa-cc on PATH when undefined. */
    checker?: RunaChecker;
}

/** The parsed flags every command shares. */
interface CliFlags {
    is_json: boolean;
    is_global: boolean;
    is_project: boolean;
    is_forced: boolean;
    is_linked: boolean;
    name: string | undefined;
    folder: string | undefined;
    dir: string | undefined;
    template: string | undefined;
    description: string | undefined;
    owner: string | undefined;
    repo: string | undefined;
    is_private: boolean;
}

/** A command's answer: what `--json` prints, the lines a person reads, and the exit code. */
interface CommandResult {
    map_json: Record<string, unknown>;
    list_lines: string[];
    exit_code: number;
}

/** The `cookbooks` command line. */
export class Cli {
    /** Where package.json lies from this file, in both dist/ and build/src/. */
    static readonly LIST_PACKAGE_PATHS = ["../package.json", "../../package.json"];
    /** This package's version, as its package.json gives it, so a release never reports another. */
    static readonly VERSION = Cli._package_version();
    /** Exit code of a command that succeeded. */
    static readonly EXIT_OK = 0;
    /** Exit code of a command that failed, or of a check that refused the cookbook. */
    static readonly EXIT_FAILED = 1;
    /** Exit code of a check no compiler could run. */
    static readonly EXIT_CHECKER_UNAVAILABLE = 2;
    /** The environment variable that points `owner/repo` sources at another GitHub, for mirrors and tests. */
    static readonly ENV_GITHUB_BASE = "COOKBOOKS_GITHUB_BASE";
    /** The environment variable that points publishing at another GitHub API, for tests and GitHub Enterprise. */
    static readonly ENV_GITHUB_API = "COOKBOOKS_GITHUB_API";

    private static readonly _HELP = [
        "Usage: cookbooks <command> [options]",
        "",
        "Manage Cookbooks:",
        "  add <source>         Install a cookbook with its dependencies and skills (alias: a)",
        "                       e.g. rollrook-ai/gwatch-cookbook",
        "                            rollrook-ai/cookbooks/gwatch@v0.1.0",
        "                            https://github.com/rollrook-ai/gwatch-cookbook.git@v0.1.0",
        "                            ./my-cookbook",
        "                       A repository root from git is installed as a git clone;",
        "                       a folder inside a repository, or a local directory, as a copy",
        "  remove <names...>    Remove installed cookbooks (alias: rm)",
        "  list, ls             List installed cookbooks",
        "  update [name[@ref]]  Update cookbooks to the newest commit of their ref (alias: upgrade)",
        "  info <name>          Show one installed cookbook",
        "",
        "Author:",
        "  init [dir]           Create a cookbook: cookbook.toml, main.runa, skills/, README.md",
        "  init <dir> --template <template>",
        "                       Create a cookbook from a template, in a new git repository",
        "  templates            List the templates that come with cookbooks",
        "  owners               List the GitHub user and organizations a cookbook can be published under",
        "  publish [dir]        Make the cookbook's GitHub repository if needed, point origin at it and push",
        "  skill add <source>   Add a skill as a submodule under skills/ and to [skills]",
        "  skill remove <name>  Remove a skill, and its submodule when nothing else uses it (alias: skill rm)",
        "  check [dir]          Check a cookbook's manifest and compile it with runa-cc",
        "",
        "Add Options:",
        "  -g, --global         Install globally (~/.cookbooks) instead of in the project (./.cookbooks)",
        "  -y, --yes            Accepted for symmetry with skills; cookbooks never prompts",
        "  --link               Link a local directory into place instead of copying it",
        "  --force              Replace an installed clone that has local changes or commits",
        "",
        "List, Update and Info Options:",
        "  -g, --global         Global cookbooks only",
        "  -p, --project        Project cookbooks only",
        "  --force              Update: discard a clone's uncommitted changes and diverged commits",
        "",
        "Remove Options:",
        "  -g, --global         Remove from global scope",
        "  --force              Remove a cookbook others depend on, or a clone with local work",
        "",
        "Init Options:",
        "  --name <name>        The cookbook's name (default: the directory's name)",
        "  --template <t>       A built-in template's name, owner/repo, a git url or a directory",
        "  --description <d>    What the cookbook is for, written to cookbook.toml",
        "",
        "Publish Options:",
        "  --owner <login>      The user or organization to publish under (default: the signed-in user)",
        "  --repo <name>        The repository's name (default: the cookbook's name)",
        "  --private            Make a new repository private",
        "  --force              Point an origin that names another repository at this one",
        "",
        "Skill Options:",
        "  --path <folder>      The skill's folder inside its repository (default: the root)",
        "  --name <name>        The skill's name under [skills] (default: its SKILL.md name)",
        "  --dir <cookbook>     The cookbook to change (default: the current directory)",
        "",
        "Options:",
        "  --json               Output results as JSON (machine-readable)",
        "  --help, -h           Show this help message",
        "  --version, -v        Show version number",
        "",
        "Examples:",
        "  $ cookbooks add rollrook-ai/gwatch-cookbook",
        "  $ cookbooks add rollrook-ai/gwatch-cookbook@v0.2.0 -g",
        "  $ cookbooks add ~/src/my-cookbook --link",
        "  $ cookbooks ls --json",
        "  $ cookbooks update gwatch-cuda-auto-optimization",
        "  $ cookbooks rm gwatch-cuda-auto-optimization",
        "  $ cookbooks init my-cookbook",
        "  $ cookbooks init my-cookbook --template bye-world --description \"Tidy a repository's issues.\"",
        "  $ cookbooks publish my-cookbook --owner rollrook-ai --private",
        "  $ cookbooks skill add rollrook-ai/G-Watch@v1.0 --path skills/gwatch-cuda-pc-sampling",
        "  $ cookbooks check",
        "",
    ].join("\n");

    private readonly _options: CliOptions;
    private readonly _git: Git;
    private readonly _parser: SourceParser;
    private readonly _skills_runner: SkillsRunner;
    private readonly _checker: RunaChecker;

    /** @param options - the arguments, directories, environment, streams and injectable runners */
    constructor(options: CliOptions) {
        this._options = options;
        this._git = new Git(options.env);
        this._parser = new SourceParser({
            cwd: options.cwd,
            home: options.home,
            github_base: options.env[Cli.ENV_GITHUB_BASE],
        });
        this._skills_runner = options.skills_runner ?? new NpxSkillsRunner(options.env);
        this._checker = options.checker ?? new RunaCcCliChecker(options.env);
    }

    /**
     * Run the command line.
     *
     * @returns the process exit code
     */
    async run(): Promise<number> {
        const is_json = this._options.list_argv.includes("--json");
        const command = this._options.list_argv.find((arg) => !arg.startsWith("-")) ?? "";
        try {
            const result = await this._dispatch();
            if (is_json) {
                this._options.stdout.write(`${JSON.stringify({ ok: result.exit_code === Cli.EXIT_OK, ...result.map_json }, null, 2)}\n`);
            } else if (result.list_lines.length > 0) {
                this._options.stdout.write(`${result.list_lines.join("\n")}\n`);
            }
            return result.exit_code;
        } catch (err: unknown) {
            if (!(err instanceof CookbooksError)) {
                throw err;
            }
            if (is_json) {
                this._options.stdout.write(`${JSON.stringify({
                    ok: false,
                    command,
                    error: { code: err.code, message: err.message },
                }, null, 2)}\n`);
            } else {
                this._options.stderr.write(`error: ${err.message}\n`);
                if (err instanceof UsageError) {
                    this._options.stderr.write("Run cookbooks --help for usage.\n");
                }
            }
            return Cli.EXIT_FAILED;
        }
    }

    private async _dispatch(): Promise<CommandResult> {
        let parsed: ReturnType<typeof Cli._parse> | undefined = undefined;
        try {
            parsed = Cli._parse(this._options.list_argv);
        } catch (err: unknown) {
            if (err instanceof TypeError) {
                throw new UsageError(err.message);
            }
            throw err;
        }
        const list_positionals = parsed.list_positionals;
        const flags = parsed.flags;
        if (parsed.is_version) {
            return Cli._text({ list_lines: [Cli.VERSION], map_json: { command: "version", version: Cli.VERSION } });
        }
        const command = list_positionals[0];
        if (parsed.is_help || command === undefined) {
            return Cli._text({ list_lines: [Cli._HELP.trimEnd()], map_json: { command: "help", help: Cli._HELP } });
        }
        const list_args = list_positionals.slice(1);
        switch (command) {
            case "add":
            case "a":
                return this._add({ list_args, flags });
            case "list":
            case "ls":
                return this._list(flags);
            case "remove":
            case "rm":
                return this._remove({ list_args, flags });
            case "update":
            case "upgrade":
                return this._update({ list_args, flags });
            case "info":
                return this._info({ list_args, flags });
            case "init":
                return flags.template === undefined
                    ? this._init({ list_args, flags })
                    : this._init_from_template({ list_args, flags, template: flags.template });
            case "templates":
                return Cli._templates();
            case "owners":
                return this._owners();
            case "publish":
                return this._publish({ list_args, flags });
            case "check":
                return this._check({ list_args, flags });
            case "skill":
            case "skills":
                return this._skill({ list_args, flags });
            default:
                throw new UsageError(`unknown command: ${command}`);
        }
    }

    private static _parse(list_argv: readonly string[]): {
        list_positionals: string[];
        flags: CliFlags;
        is_help: boolean;
        is_version: boolean;
    } {
        const parsed = parseArgs({
            args: [...list_argv],
            allowPositionals: true,
            strict: true,
            options: {
                json: { type: "boolean" },
                global: { type: "boolean", short: "g" },
                project: { type: "boolean", short: "p" },
                yes: { type: "boolean", short: "y" },
                force: { type: "boolean" },
                link: { type: "boolean" },
                name: { type: "string" },
                path: { type: "string" },
                dir: { type: "string" },
                template: { type: "string" },
                description: { type: "string" },
                owner: { type: "string" },
                repo: { type: "string" },
                private: { type: "boolean" },
                help: { type: "boolean", short: "h" },
                version: { type: "boolean", short: "v" },
            },
        });
        if (parsed.values.global === true && parsed.values.project === true) {
            throw new UsageError("--global and --project cannot be combined");
        }
        return {
            list_positionals: parsed.positionals,
            flags: {
                is_json: parsed.values.json === true,
                is_global: parsed.values.global === true,
                is_project: parsed.values.project === true,
                is_forced: parsed.values.force === true,
                is_linked: parsed.values.link === true,
                name: parsed.values.name,
                folder: parsed.values.path,
                dir: parsed.values.dir,
                template: parsed.values.template,
                description: parsed.values.description,
                owner: parsed.values.owner,
                repo: parsed.values.repo,
                is_private: parsed.values.private === true,
            },
            is_help: parsed.values.help === true,
            is_version: parsed.values.version === true,
        };
    }

    private _scope(kind: ScopeKind): Scope {
        return new Scope({
            kind,
            root: kind === "global" ? this._options.home : this._options.cwd,
        });
    }

    private _list_scope_kinds(flags: CliFlags): ScopeKind[] {
        if (flags.is_global) {
            return ["global"];
        }
        return flags.is_project ? ["project"] : ["project", "global"];
    }

    private _installer(options: { kind: ScopeKind; flags: CliFlags }): Installer {
        const sink = options.flags.is_json ? this._options.stderr : this._options.stdout;
        return new Installer({
            scope: this._scope(options.kind),
            git: this._git,
            skills_runner: this._skills_runner,
            parser: this._parser,
            on_progress: (message) => sink.write(`${message}\n`),
        });
    }

    private async _add(options: { list_args: string[]; flags: CliFlags }): Promise<CommandResult> {
        const source_text = Cli._exactly_one({ list_args: options.list_args, what: "add <source>" });
        const source = this._parser.parse(source_text);
        if (options.flags.is_linked && source.type !== "local") {
            throw new UsageError(`--link takes a directory on this machine, not ${source_text}`);
        }
        const kind: ScopeKind = options.flags.is_global ? "global" : "project";
        const list_outcomes = await this._installer({ kind, flags: options.flags }).add({
            source,
            is_linked: options.flags.is_linked,
            is_forced: options.flags.is_forced,
        });
        const requested = list_outcomes[0];
        if (requested === undefined) {
            throw new ManifestError(`${source_text} is a cookbook already being installed`);
        }
        const list_skills = list_outcomes.flatMap((outcome) => outcome.list_skills_installed);
        return Cli._text({
            list_lines: [
                `Done: ${requested.entry.name} ${requested.entry.version} in ${requested.entry.path} (${requested.entry.install})`,
                ...(list_outcomes.length > 1
                    ? [`Dependencies: ${list_outcomes.slice(1).map((outcome) => `${outcome.entry.name} (${outcome.status})`).join(", ")}`]
                    : []),
                ...(list_skills.length > 0 ? [`Skills: ${list_skills.join(", ")}`] : []),
            ],
            map_json: {
                command: "add",
                scope: kind,
                cookbook: Cli._outcome_json(requested),
                dependencies: list_outcomes.slice(1).map((outcome) => Cli._outcome_json(outcome)),
                skills_installed: list_skills,
            },
        });
    }

    private async _list(flags: CliFlags): Promise<CommandResult> {
        const list_entries: LockEntry[] = [];
        for (const kind of this._list_scope_kinds(flags)) {
            const lock = LockFile.read(this._scope(kind).lock_path);
            list_entries.push(...[...lock.map_entries.values()].sort((a, b) => a.name.localeCompare(b.name)));
        }
        const map_dirty = new Map<LockEntry, boolean | undefined>();
        for (const entry of list_entries) {
            map_dirty.set(entry, await Installer.is_dirty({ entry, git: this._git }));
        }
        const list_lines: string[] = [];
        if (list_entries.length === 0) {
            list_lines.push("No cookbooks installed.");
        }
        for (const kind of this._list_scope_kinds(flags)) {
            const list_scoped = list_entries.filter((entry) => entry.scope === kind);
            if (list_scoped.length === 0) {
                continue;
            }
            list_lines.push(kind === "global" ? "Global cookbooks" : "Project cookbooks");
            for (const entry of list_scoped) {
                const ref = entry.ref === undefined ? "" : `@${entry.ref}`;
                const dependency = entry.is_direct ? "" : `  (dependency of ${entry.list_required_by.join(", ")})`;
                list_lines.push(
                    `  ${entry.name} ${entry.version}  ${entry.source}${ref}  ${Installer.short_commit(entry.commit)}`
                    + `  ${Cli._install_text({ entry, is_dirty: map_dirty.get(entry) })}${dependency}`,
                );
            }
            list_lines.push("");
        }
        return Cli._text({
            list_lines: list_lines.length > 0 && list_lines[list_lines.length - 1] === "" ? list_lines.slice(0, -1) : list_lines,
            map_json: {
                command: "list",
                cookbooks: list_entries.map((entry) => ({
                    ...LockFile.entry_to_wire(entry),
                    dirty: map_dirty.get(entry) ?? null,
                })),
            },
        });
    }

    private async _remove(options: { list_args: string[]; flags: CliFlags }): Promise<CommandResult> {
        if (options.list_args.length === 0) {
            throw new UsageError("remove needs at least one cookbook name");
        }
        const kind: ScopeKind = options.flags.is_global ? "global" : "project";
        const installer = this._installer({ kind, flags: options.flags });
        const list_removed: LockEntry[] = [];
        const list_skills_removed: string[] = [];
        for (const name of options.list_args) {
            if (!installer.map_entries.has(name) && kind === "project") {
                const global_lock = LockFile.read(this._scope("global").lock_path);
                if (global_lock.map_entries.has(name)) {
                    throw new NotFoundError(`${name} is not installed in this project; it is global, remove it with -g`);
                }
            }
            const outcome = await installer.remove({ name, is_forced: options.flags.is_forced });
            list_removed.push(...outcome.list_removed);
            list_skills_removed.push(...outcome.list_skills_removed);
        }
        return Cli._text({
            list_lines: [
                `Removed ${list_removed.map((entry) => entry.name).join(", ")}`,
                ...(list_skills_removed.length > 0 ? [`Skills removed: ${list_skills_removed.join(", ")}`] : []),
            ],
            map_json: {
                command: "remove",
                scope: kind,
                removed: list_removed.map((entry) => ({ name: entry.name, scope: entry.scope, path: entry.path })),
                skills_removed: list_skills_removed,
            },
        });
    }

    private async _update(options: { list_args: string[]; flags: CliFlags }): Promise<CommandResult> {
        if (options.list_args.length > 1) {
            throw new UsageError("update takes at most one cookbook name");
        }
        const target = options.list_args[0];
        const split = target === undefined ? { spec: undefined, ref: undefined } : SourceParser.split_ref(target);
        const list_kinds = split.spec === undefined
            ? this._list_scope_kinds(options.flags)
            : [this._find_scope({ name: split.spec, flags: options.flags })];
        const list_outcomes: InstallOutcome[] = [];
        for (const kind of list_kinds) {
            const installer = this._installer({ kind, flags: options.flags });
            list_outcomes.push(...await installer.update({
                name: split.spec,
                ref: split.ref,
                is_forced: options.flags.is_forced,
            }));
        }
        const list_changed = list_outcomes.filter((outcome) => outcome.status !== "unchanged");
        return Cli._text({
            list_lines: list_outcomes.length === 0
                ? ["No cookbooks installed."]
                : [
                    list_changed.length === 0
                        ? "All cookbooks are up to date."
                        : `Updated ${list_changed.map((outcome) => outcome.entry.name).join(", ")}`,
                ],
            map_json: {
                command: "update",
                updates: list_outcomes.map((outcome) => ({
                    name: outcome.entry.name,
                    scope: outcome.entry.scope,
                    status: outcome.status,
                    install: outcome.entry.install,
                    ref: outcome.entry.ref ?? null,
                    from: outcome.previous_commit ?? null,
                    to: outcome.entry.commit ?? null,
                    skills_installed: outcome.list_skills_installed,
                    skills_removed: outcome.list_skills_removed,
                })),
            },
        });
    }

    private _find_scope(options: { name: string; flags: CliFlags }): ScopeKind {
        for (const kind of this._list_scope_kinds(options.flags)) {
            if (LockFile.read(this._scope(kind).lock_path).map_entries.has(options.name)) {
                return kind;
            }
        }
        throw new NotFoundError(`${options.name} is not installed`);
    }

    private async _info(options: { list_args: string[]; flags: CliFlags }): Promise<CommandResult> {
        const name = Cli._exactly_one({ list_args: options.list_args, what: "info <name>" });
        const kind = this._find_scope({ name, flags: options.flags });
        const entry = LockFile.read(this._scope(kind).lock_path).map_entries.get(name);
        if (entry === undefined) {
            throw new NotFoundError(`${name} is not installed`);
        }
        let manifest: CookbookManifest | undefined = undefined;
        if (fs.existsSync(path.join(entry.path, Manifest.MANIFEST_FILE))) {
            manifest = Manifest.read(entry.path);
        }
        const list_dependencies = manifest === undefined ? [] : [...manifest.map_dependencies.keys()];
        const is_dirty = await Installer.is_dirty({ entry, git: this._git });
        const list_lines = [
            `${entry.name} ${entry.version}`,
            ...(entry.description === "" ? [] : [`  ${entry.description}`]),
            `  Source:       ${entry.source}${entry.ref === undefined ? "" : `@${entry.ref}`} (${entry.source_type})`,
            `  Commit:       ${entry.commit ?? "none"}`,
            `  Install:      ${Cli._install_text({ entry, is_dirty })}`,
            `  Scope:        ${entry.scope}`,
            `  Path:         ${entry.path}`,
            `  Entry:        ${manifest?.entry ?? Manifest.ENTRY_DEFAULT}${manifest === undefined ? " (directory missing)" : ""}`,
            `  Dependencies: ${list_dependencies.length === 0 ? "none" : list_dependencies.join(", ")}`,
            ...(entry.is_direct ? [] : [`  Required by:  ${entry.list_required_by.join(", ")}`]),
            `  Skills:       ${entry.list_skills.length === 0 ? "none" : ""}`,
            ...entry.list_skills.map((skill) => `    ${skill.installed_name}  ${skill.folder}  ${Installer.short_commit(skill.commit)}`),
            `  Installed:    ${entry.installed_at}`,
            `  Updated:      ${entry.updated_at}`,
        ];
        return Cli._text({
            list_lines: list_lines.map((line) => line.trimEnd()),
            map_json: {
                command: "info",
                cookbook: {
                    ...LockFile.entry_to_wire(entry),
                    dirty: is_dirty ?? null,
                    entry: manifest?.entry ?? null,
                    dependencies: list_dependencies,
                    is_present: manifest !== undefined,
                },
            },
        });
    }

    private _init(options: { list_args: string[]; flags: CliFlags }): CommandResult {
        if (options.list_args.length > 1) {
            throw new UsageError("init takes at most one directory");
        }
        const dir = path.resolve(this._options.cwd, options.list_args[0] ?? ".");
        const outcome = Scaffold.init({
            dir,
            name: options.flags.name,
            description: options.flags.description,
        });
        return Cli._text({
            list_lines: [
                `Created cookbook ${outcome.name} in ${outcome.dir}`,
                ...outcome.list_files.map((file) => `  ${file}`),
            ],
            map_json: {
                command: "init",
                name: outcome.name,
                dir: outcome.dir,
                files: outcome.list_files,
            },
        });
    }

    private async _init_from_template(options: {
        list_args: string[];
        flags: CliFlags;
        template: string;
    }): Promise<CommandResult> {
        const dir_arg = Cli._exactly_one({ list_args: options.list_args, what: "init <dir> --template <template>" });
        const outcome = await new Templates({ git: this._git, parser: this._parser }).init({
            dir: path.resolve(this._options.cwd, dir_arg),
            name: options.flags.name,
            description: options.flags.description ?? "",
            template: options.template,
        });
        return Cli._text({
            list_lines: [
                `Created cookbook ${outcome.name} in ${outcome.dir} from ${outcome.template_name ?? outcome.template_source ?? options.template}`,
                ...outcome.list_files.map((file) => `  ${file}`),
                ...outcome.list_submodules.map((submodule) => `  ${submodule.path} at ${Installer.short_commit(submodule.commit)}`),
                `  Committed ${Installer.short_commit(outcome.commit)} on ${Templates.BRANCH_INITIAL}`,
            ],
            map_json: {
                command: "init",
                name: outcome.name,
                dir: outcome.dir,
                description: outcome.description,
                files: outcome.list_files,
                template: {
                    name: outcome.template_name ?? null,
                    source: outcome.template_source ?? null,
                    commit: outcome.template_commit ?? null,
                },
                submodules: outcome.list_submodules,
                branch: Templates.BRANCH_INITIAL,
                commit: outcome.commit,
            },
        });
    }

    private static _templates(): CommandResult {
        return Cli._text({
            list_lines: Templates.LIST_BUILT_IN.map((template) => (
                `  ${template.name}${template.source === undefined ? "" : `  (${template.source})`}\n      ${template.description}`
            )),
            map_json: {
                command: "templates",
                templates: Templates.LIST_BUILT_IN.map((template) => ({
                    name: template.name,
                    title: template.title,
                    description: template.description,
                    source: template.source ?? null,
                })),
            },
        });
    }

    private async _github(): Promise<{ auth: GitHubAuth; client: GitHubClient }> {
        const auth = await new GitHubAuthFinder({ env: this._options.env, home: this._options.home }).find();
        return {
            auth,
            client: new GitHubClient({ auth, api_base: this._options.env[Cli.ENV_GITHUB_API] }),
        };
    }

    private async _owners(): Promise<CommandResult> {
        const github = await this._github();
        const list_owners = await github.client.owners();
        const login = list_owners[0]?.login ?? "";
        return Cli._text({
            list_lines: [
                `Signed in to GitHub as ${login}, through ${GitHubClient.source_text(github.auth.source)}`,
                ...list_owners.map((owner) => (
                    `  ${owner.login}  ${owner.kind === "user" ? "you" : "organization"}${owner.name === undefined ? "" : `  ${owner.name}`}`
                )),
            ],
            map_json: {
                command: "owners",
                auth: { source: github.auth.source, login },
                owners: list_owners.map((owner) => ({
                    login: owner.login,
                    kind: owner.kind,
                    name: owner.name ?? null,
                    avatar_url: owner.avatar_url ?? null,
                })),
            },
        });
    }

    private async _publish(options: { list_args: string[]; flags: CliFlags }): Promise<CommandResult> {
        if (options.list_args.length > 1) {
            throw new UsageError("publish takes at most one directory");
        }
        const dir = path.resolve(this._options.cwd, options.list_args[0] ?? ".");
        Manifest.read(dir);
        const github = await this._github();
        const outcome = await new Publisher({ git: this._git, client: github.client, auth: github.auth }).publish({
            dir,
            owner: options.flags.owner,
            name: options.flags.repo,
            is_private: options.flags.is_private,
            is_forced: options.flags.is_forced,
        });
        const visibility = outcome.repository.is_private ? " (private)" : "";
        return Cli._text({
            list_lines: [
                `${outcome.is_created ? "Created" : "Pushed to"} ${outcome.repository.full_name}${visibility}: ${outcome.repository.html_url}`,
                `  Pushed ${outcome.branch} at ${Installer.short_commit(outcome.commit)}${outcome.is_origin_set ? "; origin points there" : ""}`,
                ...(outcome.is_dirty ? ["  warning: uncommitted changes were not pushed"] : []),
            ],
            map_json: {
                command: "publish",
                dir,
                auth: { source: github.auth.source, login: outcome.login },
                repository: {
                    owner: outcome.repository.owner,
                    name: outcome.repository.name,
                    full_name: outcome.repository.full_name,
                    html_url: outcome.repository.html_url,
                    clone_url: outcome.repository.clone_url,
                    private: outcome.repository.is_private,
                    created: outcome.is_created,
                },
                origin_set: outcome.is_origin_set,
                branch: outcome.branch,
                commit: outcome.commit,
                dirty: outcome.is_dirty,
            },
        });
    }

    private async _skill(options: { list_args: string[]; flags: CliFlags }): Promise<CommandResult> {
        const action = options.list_args[0];
        const list_rest = options.list_args.slice(1);
        const cookbook_dir = path.resolve(this._options.cwd, options.flags.dir ?? ".");
        const cookbook_skills = new CookbookSkills(this._git);
        if (action === "add") {
            const source = this._parser.parse(Cli._exactly_one({ list_args: list_rest, what: "skill add <source>" }));
            const outcome = await cookbook_skills.add({
                cookbook_dir,
                source,
                folder: options.flags.folder,
                name: options.flags.name,
            });
            return Cli._text({
                list_lines: [
                    `Added skill ${outcome.name} from ${outcome.folder}`,
                    `  Submodule ${outcome.submodule} at ${Installer.short_commit(outcome.commit)}${outcome.ref === undefined ? "" : ` (${outcome.ref})`}`,
                ],
                map_json: {
                    command: "skill add",
                    skill: {
                        name: outcome.name,
                        folder: outcome.folder,
                        submodule: outcome.submodule,
                        url: outcome.url,
                        ref: outcome.ref ?? null,
                        commit: outcome.commit,
                    },
                },
            });
        }
        if (action === "remove" || action === "rm") {
            const name = Cli._exactly_one({ list_args: list_rest, what: "skill remove <name>" });
            const outcome = await cookbook_skills.remove({ cookbook_dir, name });
            return Cli._text({
                list_lines: [
                    `Removed skill ${outcome.name}`,
                    ...(outcome.removed_submodule === undefined ? [] : [`  Removed submodule ${outcome.removed_submodule}`]),
                ],
                map_json: {
                    command: "skill remove",
                    skill: {
                        name: outcome.name,
                        folder: outcome.folder,
                        removed_submodule: outcome.removed_submodule ?? null,
                    },
                },
            });
        }
        throw new UsageError("skill takes add <source> or remove <name>");
    }

    private async _check(options: { list_args: string[]; flags: CliFlags }): Promise<CommandResult> {
        if (options.list_args.length > 1) {
            throw new UsageError("check takes at most one directory");
        }
        const dir = path.resolve(this._options.cwd, options.list_args[0] ?? ".");
        const manifest = Manifest.read(dir);
        const list_problems = this._manifest_problems({ dir, manifest });
        const result = await this._checker.check(dir);
        const has_errors = list_problems.some((problem) => problem.severity === "error");
        let status: "ok" | "refused" | "unavailable" = result.status;
        if (has_errors) {
            status = "refused";
        }
        const exit_code = status === "ok"
            ? Cli.EXIT_OK
            : status === "refused" ? Cli.EXIT_FAILED : Cli.EXIT_CHECKER_UNAVAILABLE;
        return {
            exit_code,
            list_lines: [
                ...list_problems.map((problem) => `${problem.severity}: ${problem.message}`),
                ...Cli._check_lines(result),
                status === "ok"
                    ? `${manifest.name} checks clean`
                    : status === "refused"
                        ? `${manifest.name} is refused`
                        : `${manifest.name}: manifest checked; not compiled (checker unavailable)`,
            ],
            map_json: {
                command: "check",
                status,
                dir,
                cookbook: { name: manifest.name, version: manifest.version, entry: manifest.entry },
                manifest_problems: list_problems,
                compiler: result.status === "unavailable"
                    ? { status: result.status, checker: result.checker, reason: result.reason }
                    : { status: result.status, checker: result.checker, diagnostics: result.list_diagnostics },
            },
        };
    }

    private _manifest_problems(options: {
        dir: string;
        manifest: CookbookManifest;
    }): { severity: "error" | "warning"; message: string }[] {
        const list_problems: { severity: "error" | "warning"; message: string }[] = options.manifest.list_warnings
            .map((message) => ({ severity: "warning", message }));
        if (!fs.existsSync(path.join(options.dir, options.manifest.entry))) {
            list_problems.push({ severity: "error", message: `entry ${options.manifest.entry} does not exist` });
        }
        for (const [skill_name, folder] of options.manifest.map_skills) {
            if (!SkillFolder.is_skill(path.join(options.dir, folder))) {
                list_problems.push({
                    severity: "error",
                    message: `skill ${skill_name}: no ${SkillFolder.SKILL_FILE} in ${folder} (is its submodule checked out?)`,
                });
            }
        }
        for (const dependency_name of options.manifest.map_dependencies.keys()) {
            const list_candidates = [
                path.join(options.dir, Scope.COOKBOOKS_DIR, dependency_name),
                path.join(this._options.home, Scope.COOKBOOKS_DIR, dependency_name),
            ];
            if (!list_candidates.some((candidate) => fs.existsSync(path.join(candidate, Manifest.MANIFEST_FILE)))) {
                list_problems.push({
                    severity: "warning",
                    message: `dependency ${dependency_name} is not installed in .cookbooks or ~/.cookbooks`,
                });
            }
        }
        return list_problems;
    }

    private static _check_lines(result: CheckResult): string[] {
        if (result.status === "unavailable") {
            return [`warning: cannot compile-check: ${result.reason}`];
        }
        return result.list_diagnostics.map((diagnostic) => {
            const location = diagnostic.file === undefined
                ? ""
                : `${diagnostic.file}${diagnostic.line === undefined ? "" : `:${diagnostic.line}:${diagnostic.column ?? 1}`}: `;
            return `${location}${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}`;
        });
    }

    private static _install_text(options: { entry: LockEntry; is_dirty: boolean | undefined }): string {
        if (options.entry.install === "link") {
            return `link to ${options.entry.url}`;
        }
        return options.is_dirty === true ? `${options.entry.install}, uncommitted changes` : options.entry.install;
    }

    private static _outcome_json(outcome: InstallOutcome): Record<string, unknown> {
        return {
            ...LockFile.entry_to_wire(outcome.entry),
            status: outcome.status,
            skills_installed: outcome.list_skills_installed,
        };
    }

    private static _exactly_one(options: { list_args: string[]; what: string }): string {
        const first = options.list_args[0];
        if (first === undefined || options.list_args.length > 1) {
            throw new UsageError(`usage: cookbooks ${options.what}`);
        }
        return first;
    }

    private static _text(options: { list_lines: string[]; map_json: Record<string, unknown> }): CommandResult {
        return {
            map_json: options.map_json,
            list_lines: options.list_lines,
            exit_code: Cli.EXIT_OK,
        };
    }

    /** Read this package's version from its package.json. */
    private static _package_version(): string {
        const here = path.dirname(new URL(import.meta.url).pathname);
        for (const relative of Cli.LIST_PACKAGE_PATHS) {
            const candidate = path.join(here, relative);
            if (!fs.existsSync(candidate)) {
                continue;
            }
            const parsed: unknown = JSON.parse(fs.readFileSync(candidate, "utf8"));
            if (typeof parsed === "object" && parsed !== null && "name" in parsed && "version" in parsed && parsed.name === "cookbooks" && typeof parsed.version === "string") {
                return parsed.version;
            }
        }
        return "unknown";
    }
}
