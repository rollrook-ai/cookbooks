import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConflictError, GitError, ManifestError, UsageError } from "./errors.js";
import type { Git } from "./git.js";
import { Manifest } from "./manifest.js";
import { Scaffold } from "./scaffold.js";
import { Scope } from "./scope.js";
import { type Source, SourceParser } from "./source.js";

/** A template that comes with cookbooks, chosen by its name. */
export interface BuiltInTemplate {
    /** What `--template` names it by. */
    name: string;
    /** Its name as a person reads it. */
    title: string;
    /** What a cookbook started from it has, in a sentence. */
    description: string;
    /** Where it is fetched from, as `add` reads a source; undefined for one cookbooks writes itself. */
    source: string | undefined;
}

/** A skill repository a template pins as a git submodule, pinned the same in the new cookbook. */
export interface PinnedSubmodule {
    /** Its folder from the cookbook root. */
    path: string;
    /** The repository it clones. */
    url: string;
    /** The commit it is pinned at. */
    commit: string;
}

/** A cookbook made from a template. */
export interface TemplateInitOutcome {
    /** The new cookbook's root, a git repository of its own. */
    dir: string;
    /** Its name in cookbook.toml. */
    name: string;
    /** Its description in cookbook.toml. */
    description: string;
    /** The template's built-in name, undefined for one named by its source. */
    template_name: string | undefined;
    /** The template's source as given or as the built-in names it, undefined for one cookbooks writes. */
    template_source: string | undefined;
    /** The template's commit, undefined for one that is not a git repository. */
    template_commit: string | undefined;
    /** The files written, from the root, submodules' own files left out. */
    list_files: string[];
    /** The skill submodules the template pins, checked out at the same commits. */
    list_submodules: PinnedSubmodule[];
    /** The first commit of the new repository. */
    commit: string;
}

/** A template's files as fetched, before they are copied. */
interface FetchedTemplate {
    /** The directory holding its cookbook.toml. */
    root: string;
    /** Its files from the root, submodules left out. */
    list_files: string[];
    /** Its submodules, by their folder from the root. */
    list_submodules: PinnedSubmodule[];
    /** Its commit when it is a git repository. */
    commit: string | undefined;
    /** The settings .gitmodules gives each submodule besides its path and url, by its folder from the root. */
    map_module_settings: Map<string, Map<string, string>>;
}

/** Makes a new cookbook from a template: a cookbook whose files are copied, whose name and description are
 * rewritten for the new one, and whose skill submodules are pinned at the same commits, in a new git repository. */
export class Templates {
    /** The template `init --template` falls back to: what `init` writes, as a repository. */
    static readonly TEMPLATE_MINIMAL = "minimal";
    /** The templates that come with cookbooks. */
    static readonly LIST_BUILT_IN: readonly BuiltInTemplate[] = [
        {
            name: Templates.TEMPLATE_MINIMAL,
            title: "Minimal",
            description: "One task, main, and an empty skills folder, ready for the first step.",
            source: undefined,
        },
        {
            name: "bye-world",
            title: "bye-world",
            description: "A whole cookbook to start from: modules, async and wait, defer, loops, handlers and sh, "
                + "with two skills pinned as a submodule.",
            source: "rollrook-ai/bye-world",
        },
    ];
    /** The branch a new cookbook's repository starts on. */
    static readonly BRANCH_INITIAL = "main";
    private static readonly _GITLINK_MODE = "160000";
    private static readonly _GITMODULES_FILE = ".gitmodules";
    private static readonly _SET_SKIPPED = new Set([".git", Scope.COOKBOOKS_DIR]);
    private static readonly _PATTERN_MODULE_KEY = /^submodule\.(.+)\.([A-Za-z]+)=(.*)$/;
    private static readonly _LIST_KEPT_MODULE_KEYS = ["branch", "shallow", "update", "ignore"];

    private readonly _git: Git;
    private readonly _parser: SourceParser;

    /** @param options - the git client and the source parser templates are read with */
    constructor(options: { git: Git; parser: SourceParser }) {
        this._git = options.git;
        this._parser = options.parser;
    }

    /**
     * A template that comes with cookbooks.
     *
     * @param name - its name
     * @returns the template, undefined when none has that name
     */
    static built_in(name: string): BuiltInTemplate | undefined {
        return Templates.LIST_BUILT_IN.find((template) => template.name === name);
    }

    /**
     * Make a cookbook from a template in a new git repository, and commit it.
     *
     * @param options - the directory to make it in, absent or empty; its name, the directory's name made
     *     valid when undefined; its description; and the template, a built-in name or a source as `add` reads one
     * @returns what was made
     * @throws UsageError when no valid name can be made
     * @throws ConflictError when the directory holds anything
     * @throws ManifestError when the template is not a cookbook
     */
    async init(options: {
        dir: string;
        name: string | undefined;
        description: string;
        template: string;
    }): Promise<TemplateInitOutcome> {
        const dir = path.resolve(options.dir);
        const name = options.name ?? Scaffold.name_from_dir(dir);
        if (!Manifest.is_valid_name(name)) {
            throw new UsageError(
                `${name} is not a valid cookbook name (lowercase letters, digits and -, starting with a letter); pass --name`,
            );
        }
        if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
            throw new ConflictError(`${dir} is not empty; a cookbook from a template needs a new or empty directory`);
        }
        const built_in = fs.existsSync(path.resolve(options.template)) ? undefined : Templates.built_in(options.template);
        const work = fs.mkdtempSync(path.join(os.tmpdir(), "cookbooks-template-"));
        const was_present = fs.existsSync(dir);
        let is_done = false;
        try {
            const fetched = await this._fetch({ template: options.template, built_in, work });
            fs.mkdirSync(dir, { recursive: true });
            const list_files = this._copy({ fetched, dir });
            const manifest_file = path.join(dir, Manifest.MANIFEST_FILE);
            fs.writeFileSync(manifest_file, Manifest.with_identity({
                text: fs.readFileSync(manifest_file, "utf8"),
                name,
                version: Scaffold.VERSION_INITIAL,
                description: options.description,
            }));
            Manifest.read(dir);
            fs.writeFileSync(path.join(dir, Scaffold.README_FILE), Scaffold.readme({ name, description: options.description }));
            if (!list_files.includes(Scaffold.README_FILE)) {
                list_files.push(Scaffold.README_FILE);
            }
            if (fetched.list_submodules.length > 0) {
                fs.writeFileSync(path.join(dir, Templates._GITMODULES_FILE), Templates._gitmodules(fetched));
                list_files.push(Templates._GITMODULES_FILE);
            }
            const commit = await this._commit({
                dir,
                list_submodules: fetched.list_submodules,
                message: `Start ${name} from the ${built_in?.name ?? SourceParser.repository_name(options.template)} template`,
            });
            is_done = true;
            return {
                dir,
                name,
                description: options.description,
                template_name: built_in?.name,
                template_source: built_in === undefined ? options.template : built_in.source,
                template_commit: fetched.commit,
                list_files: list_files.sort(),
                list_submodules: fetched.list_submodules,
                commit,
            };
        } finally {
            fs.rmSync(work, { recursive: true, force: true });
            if (!is_done) {
                Templates._clear({ dir, was_present });
            }
        }
    }

    private async _fetch(options: {
        template: string;
        built_in: BuiltInTemplate | undefined;
        work: string;
    }): Promise<FetchedTemplate> {
        if (options.built_in !== undefined && options.built_in.source === undefined) {
            const root = path.join(options.work, options.built_in.name);
            Scaffold.init({ dir: root, name: options.built_in.name });
            return this._read_plain(root);
        }
        const source = this._parser.parse(options.built_in?.source ?? options.template);
        if (source.type === "local") {
            return await this._git.is_work_tree(source.location)
                ? this._read_repository({ root: source.location, origin_url: undefined })
                : this._read_plain(source.location);
        }
        const clone = await this._clone({ source, work: options.work });
        const root = source.subpath === undefined ? clone : path.join(clone, source.subpath);
        if (!fs.existsSync(root)) {
            throw new ManifestError(`${source.spec} has no folder ${source.subpath ?? ""}`);
        }
        return this._read_repository({ root, origin_url: source.location });
    }

    /** Clone a template's repository without its submodules and check out its ref. */
    private async _clone(options: { source: Source; work: string }): Promise<string> {
        const clone = path.join(options.work, SourceParser.repository_name(options.source.location) || "template");
        await this._git.run({
            cwd: options.work,
            list_args: ["clone", "--quiet", options.source.location, clone],
        });
        const ref = options.source.ref;
        if (ref !== undefined) {
            try {
                await this._git.run({ cwd: clone, list_args: ["checkout", "--quiet", "--detach", ref, "--"] });
            } catch (err: unknown) {
                if (!(err instanceof GitError)) {
                    throw err;
                }
                await this._git.run({ cwd: clone, list_args: ["checkout", "--quiet", "--detach", `origin/${ref}`, "--"] });
            }
        }
        return clone;
    }

    /** A template in a git work tree: the files git tracks or would track, and the submodules it pins. */
    private async _read_repository(options: { root: string; origin_url: string | undefined }): Promise<FetchedTemplate> {
        const root = options.root;
        Templates._require_manifest(root);
        const list_listed = (await this._git.run({
            cwd: root,
            list_args: ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        })).split("\0").filter((file) => file !== "");
        const list_staged = (await this._git.run({ cwd: root, list_args: ["ls-files", "-z", "--stage"] }))
            .split("\0")
            .filter((line) => line.startsWith(`${Templates._GITLINK_MODE} `));
        const top = await this._git.run({ cwd: root, list_args: ["rev-parse", "--show-toplevel"] });
        const prefix = await this._git.run({ cwd: root, list_args: ["rev-parse", "--show-prefix"] });
        const map_modules = await this._modules_by_path({ top, origin_url: options.origin_url });
        const list_submodules: PinnedSubmodule[] = [];
        const map_module_settings = new Map<string, Map<string, string>>();
        for (const line of list_staged) {
            const tab_index = line.indexOf("\t");
            const submodule_path = line.slice(tab_index + 1);
            const commit = line.split(" ")[1] ?? "";
            const config = map_modules.get(path.posix.join(prefix, submodule_path));
            if (config === undefined || config.get("url") === undefined) {
                throw new ManifestError(`${submodule_path} is a submodule ${Templates._GITMODULES_FILE} gives no url`);
            }
            list_submodules.push({
                path: submodule_path,
                url: config.get("url") ?? "",
                commit,
            });
            map_module_settings.set(
                submodule_path,
                new Map([...config].filter(([key]) => Templates._LIST_KEPT_MODULE_KEYS.includes(key))),
            );
        }
        const set_submodules = new Set(list_submodules.map((submodule) => submodule.path));
        return {
            root,
            list_files: [...new Set(list_listed)].filter((file) => (
                !set_submodules.has(file)
                && file !== Templates._GITMODULES_FILE
                && fs.existsSync(path.join(root, file))
            )),
            list_submodules,
            commit: await this._git.head_commit(root),
            map_module_settings,
        };
    }

    /** A template that is a plain directory: every file but `.git` and `.cookbooks`. */
    private _read_plain(root: string): FetchedTemplate {
        Templates._require_manifest(root);
        const list_files: string[] = [];
        const list_pending = [""];
        while (list_pending.length > 0) {
            const relative = list_pending.pop() ?? "";
            for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
                const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
                if (Templates._SET_SKIPPED.has(entry.name)) {
                    continue;
                }
                if (entry.isDirectory()) {
                    list_pending.push(child);
                } else {
                    list_files.push(child);
                }
            }
        }
        return {
            root,
            list_files,
            list_submodules: [],
            commit: undefined,
            map_module_settings: new Map(),
        };
    }

    /** Each submodule's settings in a repository's .gitmodules, by its folder from the repository's root. */
    private async _modules_by_path(options: {
        top: string;
        origin_url: string | undefined;
    }): Promise<Map<string, Map<string, string>>> {
        const map_by_name = new Map<string, Map<string, string>>();
        if (!fs.existsSync(path.join(options.top, Templates._GITMODULES_FILE))) {
            return new Map();
        }
        const listing = await this._git.run({
            cwd: options.top,
            list_args: ["config", "--file", Templates._GITMODULES_FILE, "--list"],
        });
        for (const line of listing.split("\n")) {
            const match = Templates._PATTERN_MODULE_KEY.exec(line);
            if (match === null) {
                continue;
            }
            const module_name = match[1] ?? "";
            const map_config = map_by_name.get(module_name) ?? new Map<string, string>();
            map_config.set(match[2] ?? "", match[3] ?? "");
            map_by_name.set(module_name, map_config);
        }
        const map_by_path = new Map<string, Map<string, string>>();
        for (const map_config of map_by_name.values()) {
            const url = map_config.get("url");
            if (url !== undefined) {
                map_config.set("url", Templates._absolute_url({ url, origin_url: options.origin_url }));
            }
            const module_path = map_config.get("path");
            if (module_path !== undefined) {
                map_by_path.set(module_path, map_config);
            }
        }
        return map_by_path;
    }

    /** The new cookbook's .gitmodules: each submodule under its folder, with the settings it had. */
    private static _gitmodules(fetched: FetchedTemplate): string {
        const list_lines: string[] = [];
        for (const submodule of [...fetched.list_submodules].sort((a, b) => a.path.localeCompare(b.path))) {
            list_lines.push(`[submodule ${JSON.stringify(submodule.path)}]`);
            list_lines.push(`\tpath = ${submodule.path}`);
            list_lines.push(`\turl = ${submodule.url}`);
            for (const [key, value] of fetched.map_module_settings.get(submodule.path) ?? []) {
                list_lines.push(`\t${key} = ${value}`);
            }
        }
        return `${list_lines.join("\n")}\n`;
    }

    /** Copy a template's files, symbolic links as links. */
    private _copy(options: { fetched: FetchedTemplate; dir: string }): string[] {
        const list_written: string[] = [];
        for (const relative of options.fetched.list_files) {
            const from = path.join(options.fetched.root, relative);
            const to = path.join(options.dir, relative);
            fs.mkdirSync(path.dirname(to), { recursive: true });
            const stat = fs.lstatSync(from);
            if (stat.isSymbolicLink()) {
                fs.symlinkSync(fs.readlinkSync(from), to);
            } else if (stat.isFile()) {
                fs.copyFileSync(from, to);
                fs.chmodSync(to, stat.mode);
            } else {
                continue;
            }
            list_written.push(relative);
        }
        return list_written;
    }

    /** Start the new cookbook's repository: its files, its submodules at their commits, one commit. */
    private async _commit(options: { dir: string; list_submodules: PinnedSubmodule[]; message: string }): Promise<string> {
        await this._git.run({ cwd: options.dir, list_args: ["init", "--quiet", `--initial-branch=${Templates.BRANCH_INITIAL}`] });
        await this._git.run({ cwd: options.dir, list_args: ["add", "--all"] });
        for (const submodule of options.list_submodules) {
            await this._git.run({
                cwd: options.dir,
                list_args: ["update-index", "--add", "--cacheinfo", `${Templates._GITLINK_MODE},${submodule.commit},${submodule.path}`],
            });
        }
        if (options.list_submodules.length > 0) {
            await this._git.update_submodules({ dir: options.dir, is_forced: false });
        }
        await this._git.run({ cwd: options.dir, list_args: ["commit", "--quiet", "--message", options.message] });
        return this._git.head_commit(options.dir);
    }

    private static _require_manifest(root: string): void {
        if (!fs.existsSync(path.join(root, Manifest.MANIFEST_FILE))) {
            throw new ManifestError(`${root} is not a cookbook: it has no ${Manifest.MANIFEST_FILE}`);
        }
    }

    /** A submodule url relative to its superproject's, made whole. */
    private static _absolute_url(options: { url: string; origin_url: string | undefined }): string {
        const is_relative = options.url.startsWith("./") || options.url.startsWith("../");
        if (!is_relative || options.origin_url === undefined || !options.origin_url.includes("://")) {
            return options.url;
        }
        const base = options.origin_url.endsWith("/") ? options.origin_url : `${options.origin_url}/`;
        return new URL(options.url, base).href;
    }

    /** Take away what a failed init left: the directory it made, or what it put in an empty one. */
    private static _clear(options: { dir: string; was_present: boolean }): void {
        if (!fs.existsSync(options.dir)) {
            return;
        }
        if (!options.was_present) {
            fs.rmSync(options.dir, { recursive: true, force: true });
            return;
        }
        for (const entry of fs.readdirSync(options.dir)) {
            fs.rmSync(path.join(options.dir, entry), { recursive: true, force: true });
        }
    }
}
