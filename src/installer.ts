import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConflictError, ManifestError, NotFoundError } from "./errors.js";
import type { Git } from "./git.js";
import { type LockEntry, LockFile, type LockedSkill } from "./lock.js";
import { type CookbookManifest, Manifest } from "./manifest.js";
import type { Scope } from "./scope.js";
import { SkillFolder, type SkillsRunner } from "./skills_runner.js";
import { type Source, SourceParser } from "./source.js";

/** What happened to one cookbook during `add` or `update`. */
export type InstallStatus = "installed" | "updated" | "unchanged" | "kept";

/** The result of installing or updating one cookbook. */
export interface InstallOutcome {
    /** Its lock entry after the operation. */
    entry: LockEntry;
    /** What happened to it. */
    status: InstallStatus;
    /** The commit it was at before, undefined when it was not installed. */
    previous_commit: string | undefined;
    /** The skills installed or reinstalled through `npx skills add`, by installed name. */
    list_skills_installed: string[];
    /** The skills removed through `npx skills remove`, by installed name. */
    list_skills_removed: string[];
}

/** The result of `remove`. */
export interface RemoveOutcome {
    /** The cookbooks removed: the one named, then the dependencies nothing else needs. */
    list_removed: LockEntry[];
    /** The skills removed through `npx skills remove`, by installed name. */
    list_skills_removed: string[];
}

/** A cookbook fetched into a working directory, before it is placed. */
interface FetchedCookbook {
    dir: string;
    commit: string | undefined;
    manifest: CookbookManifest;
    list_skills: LockedSkill[];
}

/** Installs, updates and removes the cookbooks of one scope, keeping its lock file. */
export class Installer {
    private static readonly _TEMP_PREFIX = "cookbooks-";
    private static readonly _SET_EXCLUDED_NAMES = new Set([".git"]);

    private readonly _scope: Scope;
    private readonly _git: Git;
    private readonly _skills_runner: SkillsRunner;
    private readonly _parser: SourceParser;
    private readonly _on_progress: (message: string) => void;
    private readonly _lock: LockFile;

    /**
     * @param options - the scope, the git client, the skills runner, the parser for dependency
     *     sources and where progress lines go
     */
    constructor(options: {
        scope: Scope;
        git: Git;
        skills_runner: SkillsRunner;
        parser: SourceParser;
        on_progress: (message: string) => void;
    }) {
        this._scope = options.scope;
        this._git = options.git;
        this._skills_runner = options.skills_runner;
        this._parser = options.parser;
        this._on_progress = options.on_progress;
        this._lock = LockFile.read(options.scope.lock_path);
    }

    /** The lock entries of this scope, by name. */
    get map_entries(): ReadonlyMap<string, LockEntry> {
        return this._lock.map_entries;
    }

    /**
     * Install a cookbook, its dependencies beside it and the skills each brings.
     *
     * @param source - where the cookbook comes from
     * @returns one outcome per cookbook touched, the one asked for first
     */
    async add(source: Source): Promise<InstallOutcome[]> {
        const list_outcomes: InstallOutcome[] = [];
        await this._install({
            source,
            dependency_of: undefined,
            expected_name: undefined,
            is_update: false,
            set_visiting: new Set(),
            list_outcomes,
        });
        return list_outcomes;
    }

    /**
     * Move cookbooks to the newest commit of their recorded ref, or of a new one.
     *
     * @param options - the cookbook to update, every one when undefined, and the ref to move it to
     * @returns one outcome per cookbook touched
     * @throws NotFoundError when the named cookbook is not installed in this scope
     */
    async update(options: { name: string | undefined; ref: string | undefined }): Promise<InstallOutcome[]> {
        const list_names = options.name === undefined ? [...this._lock.map_entries.keys()].sort() : [options.name];
        const list_outcomes: InstallOutcome[] = [];
        const set_done = new Set<string>();
        for (const name of list_names) {
            const entry = this._lock.map_entries.get(name);
            if (entry === undefined) {
                if (options.name !== undefined) {
                    throw new NotFoundError(`${name} is not installed in ${this._scope.kind} scope`);
                }
                continue;
            }
            if (set_done.has(name)) {
                continue;
            }
            const outcome_count = list_outcomes.length;
            await this._install({
                source: {
                    type: entry.source_type,
                    spec: entry.source,
                    location: entry.url,
                    subpath: entry.subpath,
                    ref: options.ref ?? entry.ref,
                },
                dependency_of: undefined,
                expected_name: entry.name,
                is_update: true,
                set_visiting: new Set(),
                list_outcomes,
            });
            for (const outcome of list_outcomes.slice(outcome_count)) {
                if (outcome.status !== "kept") {
                    set_done.add(outcome.entry.name);
                }
            }
        }
        return list_outcomes.filter((outcome) => outcome.status !== "kept");
    }

    /**
     * Remove a cookbook, the dependencies nothing else needs and the skills only they brought.
     *
     * @param options - the cookbook's name and whether to remove it though others depend on it
     * @returns what was removed
     * @throws NotFoundError when it is not installed in this scope
     * @throws ConflictError when another cookbook depends on it and `is_forced` is false
     */
    async remove(options: { name: string; is_forced: boolean }): Promise<RemoveOutcome> {
        const entry = this._lock.map_entries.get(options.name);
        if (entry === undefined) {
            throw new NotFoundError(`${options.name} is not installed in ${this._scope.kind} scope`);
        }
        const list_dependents = entry.list_required_by.filter((name) => this._lock.map_entries.has(name));
        if (list_dependents.length > 0 && !options.is_forced) {
            throw new ConflictError(
                `${options.name} is required by ${list_dependents.join(", ")}; pass --force to remove it anyway`,
            );
        }
        const list_removed = this._collect_removals([options.name]);
        const list_skills_removed = await this._remove_skills_of(list_removed);
        for (const removed of list_removed) {
            fs.rmSync(removed.path, { recursive: true, force: true });
            this._lock.map_entries.delete(removed.name);
        }
        list_removed.forEach((removed) => this._forget_dependent(removed.name));
        this._lock.write();
        return {
            list_removed,
            list_skills_removed,
        };
    }

    private async _install(options: {
        source: Source;
        dependency_of: string | undefined;
        expected_name: string | undefined;
        is_update: boolean;
        set_visiting: Set<string>;
        list_outcomes: InstallOutcome[];
    }): Promise<void> {
        const temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), Installer._TEMP_PREFIX));
        try {
            const fetched = await this._fetch({ source: options.source, temp_dir });
            const name = fetched.manifest.name;
            if (options.expected_name !== undefined && name !== options.expected_name) {
                throw new ManifestError(
                    `${options.source.spec} is cookbook ${name}, but it is named ${options.expected_name}`,
                );
            }
            const existing = this._lock.map_entries.get(name);
            if (options.set_visiting.has(name)) {
                this._note_dependent({ entry: existing, dependency_of: options.dependency_of });
                return;
            }
            options.set_visiting.add(name);
            if (options.dependency_of !== undefined && existing !== undefined && !options.is_update) {
                if (Installer._same_identity({ entry: existing, source: options.source })) {
                    this._note_dependent({ entry: existing, dependency_of: options.dependency_of });
                    this._lock.write();
                    options.list_outcomes.push(Installer._outcome({ entry: existing, status: "kept" }));
                    return;
                }
                const list_others = existing.list_required_by.filter((other) => other !== options.dependency_of);
                if (existing.is_direct || list_others.length > 0) {
                    throw new ConflictError(
                        `${options.dependency_of} needs ${name} from ${options.source.spec}, `
                        + `but ${name} is installed from ${existing.source}`,
                    );
                }
            }
            const is_unchanged = (
                options.is_update
                && existing !== undefined
                && fetched.commit !== undefined
                && fetched.commit === existing.commit
                && options.source.ref === existing.ref
            );
            if (is_unchanged && existing !== undefined) {
                this._on_progress(`${name} is up to date at ${Installer.short_commit(existing.commit)}`);
                options.list_outcomes.push(Installer._outcome({ entry: existing, status: "unchanged" }));
                await this._install_dependencies({
                    fetched,
                    parent: existing,
                    source: options.source,
                    set_visiting: options.set_visiting,
                    list_outcomes: options.list_outcomes,
                });
                return;
            }
            const target = this._scope.install_dir(name);
            this._place({ from: fetched.dir, to: target });
            const now = new Date().toISOString();
            const set_required_by = new Set(existing?.list_required_by ?? []);
            if (options.dependency_of !== undefined) {
                set_required_by.add(options.dependency_of);
            }
            const entry: LockEntry = {
                name,
                version: fetched.manifest.version,
                description: fetched.manifest.description,
                source: options.source.spec,
                source_type: options.source.type,
                url: options.source.location,
                subpath: options.source.subpath,
                ref: options.source.ref,
                commit: fetched.commit,
                path: target,
                scope: this._scope.kind,
                is_direct: Installer._is_direct({ existing, dependency_of: options.dependency_of, is_update: options.is_update }),
                list_required_by: [...set_required_by],
                list_skills: fetched.list_skills,
                installed_at: existing?.installed_at ?? now,
                updated_at: now,
            };
            this._lock.map_entries.set(name, entry);
            this._lock.write();
            this._on_progress(
                `${existing === undefined ? "Installed" : "Updated"} ${name} ${entry.version}`
                + ` (${Installer.short_commit(entry.commit)}) in ${target}`,
            );
            const outcome = Installer._outcome({
                entry,
                status: existing === undefined ? "installed" : "updated",
            });
            outcome.previous_commit = existing?.commit;
            options.list_outcomes.push(outcome);
            await this._install_dependencies({
                fetched,
                parent: entry,
                source: options.source,
                set_visiting: options.set_visiting,
                list_outcomes: options.list_outcomes,
            });
            await this._sync_skills({
                entry,
                previous: existing,
                do_reinstall_unchanged: !options.is_update,
                outcome,
            });
        } finally {
            fs.rmSync(temp_dir, { recursive: true, force: true });
        }
    }

    private async _install_dependencies(step: {
        fetched: FetchedCookbook;
        parent: LockEntry;
        source: Source;
        set_visiting: Set<string>;
        list_outcomes: InstallOutcome[];
    }): Promise<void> {
        const set_wanted = new Set(step.fetched.manifest.map_dependencies.keys());
        for (const [dependency_name, spec] of step.fetched.manifest.map_dependencies) {
            const dependency_source = spec.kind === "git"
                ? { ...this._parser.parse_git(spec.git), ref: spec.ref }
                : this._path_dependency({ parent: step.source, relative: spec.path });
            await this._install({
                source: dependency_source,
                dependency_of: step.parent.name,
                expected_name: dependency_name,
                is_update: false,
                set_visiting: step.set_visiting,
                list_outcomes: step.list_outcomes,
            });
        }
        const list_dropped = [...this._lock.map_entries.values()].filter((entry) => (
            entry.list_required_by.includes(step.parent.name) && !set_wanted.has(entry.name)
        ));
        for (const dropped of list_dropped) {
            dropped.list_required_by = dropped.list_required_by.filter((name) => name !== step.parent.name);
            if (!dropped.is_direct && dropped.list_required_by.length === 0) {
                const list_removed = this._collect_removals([dropped.name]);
                await this._remove_skills_of(list_removed);
                for (const removed of list_removed) {
                    fs.rmSync(removed.path, { recursive: true, force: true });
                    this._lock.map_entries.delete(removed.name);
                    this._on_progress(`Removed ${removed.name}, which ${step.parent.name} no longer needs`);
                }
            }
        }
        this._lock.write();
    }

    private _path_dependency(options: { parent: Source; relative: string }): Source {
        if (options.parent.type === "local") {
            const base = options.parent.subpath === undefined
                ? options.parent.location
                : path.join(options.parent.location, options.parent.subpath);
            const location = path.resolve(base, options.relative);
            return {
                type: "local",
                spec: location,
                location,
                subpath: undefined,
                ref: undefined,
            };
        }
        const subpath = SourceParser.normalize_subpath(
            path.posix.join(options.parent.subpath ?? "", options.relative),
        );
        return {
            type: options.parent.type,
            spec: `${options.parent.location}#${subpath}`,
            location: options.parent.location,
            subpath: subpath === "" ? undefined : subpath,
            ref: options.parent.ref,
        };
    }

    private async _fetch(options: { source: Source; temp_dir: string }): Promise<FetchedCookbook> {
        let root = options.source.location;
        let commit: string | undefined = undefined;
        const is_git = options.source.type !== "local";
        if (is_git) {
            root = path.join(options.temp_dir, "repo");
            this._on_progress(`Cloning ${options.source.location}${options.source.ref === undefined ? "" : `@${options.source.ref}`}`);
            commit = await this._git.clone({
                url: options.source.location,
                dest: root,
                ref: options.source.ref,
            });
        } else if (await this._git.is_work_tree(root)) {
            commit = await this._git.head_commit(root);
        }
        const dir = options.source.subpath === undefined ? root : path.join(root, options.source.subpath);
        if (!fs.existsSync(dir)) {
            throw new ManifestError(`${options.source.spec} has no folder ${options.source.subpath ?? ""}`);
        }
        const manifest = Manifest.read(dir);
        for (const warning of manifest.list_warnings) {
            this._on_progress(`warning: ${warning}`);
        }
        const list_skills: LockedSkill[] = [];
        for (const [skill_name, folder] of manifest.map_skills) {
            const skill_dir = path.join(dir, folder);
            if (!SkillFolder.is_skill(skill_dir)) {
                throw new ManifestError(
                    `skill ${skill_name} of ${manifest.name}: no ${SkillFolder.SKILL_FILE} in ${folder}`
                    + " (is its submodule checked out?)",
                );
            }
            list_skills.push({
                name: skill_name,
                installed_name: SkillFolder.installed_name(skill_dir),
                folder,
                commit: is_git ? await this._git.head_commit(skill_dir) : undefined,
                tree: is_git ? await this._git.tree_of(skill_dir) : undefined,
            });
        }
        return {
            dir,
            commit,
            manifest,
            list_skills,
        };
    }

    private _place(options: { from: string; to: string }): void {
        const from = path.resolve(options.from);
        const to = path.resolve(options.to);
        if (from === to || to.startsWith(`${from}${path.sep}`)) {
            throw new ConflictError(`cannot install ${from} into itself`);
        }
        fs.rmSync(to, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.cpSync(from, to, {
            recursive: true,
            filter: (source_path) => !Installer._SET_EXCLUDED_NAMES.has(path.basename(source_path)),
        });
    }

    private async _sync_skills(options: {
        entry: LockEntry;
        previous: LockEntry | undefined;
        do_reinstall_unchanged: boolean;
        outcome: InstallOutcome;
    }): Promise<void> {
        const map_previous = new Map((options.previous?.list_skills ?? []).map((skill) => [skill.name, skill]));
        for (const skill of options.entry.list_skills) {
            const previous_skill = map_previous.get(skill.name);
            const is_same = (
                previous_skill !== undefined
                && skill.tree !== undefined
                && previous_skill.tree === skill.tree
                && previous_skill.installed_name === skill.installed_name
            );
            if (is_same && !options.do_reinstall_unchanged) {
                continue;
            }
            const folder = path.join(options.entry.path, skill.folder);
            this._on_progress(`Installing skill ${skill.installed_name} from ${options.entry.name}`);
            await this._skills_runner.add({
                folder,
                is_global: this._scope.is_global,
                cwd: this._scope.root,
            });
            options.outcome.list_skills_installed.push(skill.installed_name);
        }
        const set_current = new Set(options.entry.list_skills.map((skill) => skill.installed_name));
        const list_stale = (options.previous?.list_skills ?? [])
            .map((skill) => skill.installed_name)
            .filter((installed_name) => !set_current.has(installed_name) && !this._is_skill_used(installed_name));
        if (list_stale.length > 0) {
            await this._skills_runner.remove({
                list_names: list_stale,
                is_global: this._scope.is_global,
                cwd: this._scope.root,
            });
            options.outcome.list_skills_removed.push(...list_stale);
        }
    }

    private _is_skill_used(installed_name: string): boolean {
        return [...this._lock.map_entries.values()].some((entry) => (
            entry.list_skills.some((skill) => skill.installed_name === installed_name)
        ));
    }

    private _collect_removals(list_start: string[]): LockEntry[] {
        const set_removed = new Set(list_start);
        const list_queue = [...list_start];
        while (list_queue.length > 0) {
            const removed_name = list_queue.shift() ?? "";
            for (const candidate of this._lock.map_entries.values()) {
                if (set_removed.has(candidate.name) || candidate.is_direct) {
                    continue;
                }
                const list_remaining = candidate.list_required_by.filter((name) => !set_removed.has(name));
                if (candidate.list_required_by.includes(removed_name) && list_remaining.length === 0) {
                    set_removed.add(candidate.name);
                    list_queue.push(candidate.name);
                }
            }
        }
        return [...set_removed]
            .map((name) => this._lock.map_entries.get(name))
            .filter((entry): entry is LockEntry => entry !== undefined);
    }

    private async _remove_skills_of(list_removed: LockEntry[]): Promise<string[]> {
        const set_removed_names = new Set(list_removed.map((entry) => entry.name));
        const set_kept = new Set<string>();
        for (const entry of this._lock.map_entries.values()) {
            if (!set_removed_names.has(entry.name)) {
                entry.list_skills.forEach((skill) => set_kept.add(skill.installed_name));
            }
        }
        const list_names = [...new Set(list_removed.flatMap((entry) => entry.list_skills.map((skill) => skill.installed_name)))]
            .filter((installed_name) => !set_kept.has(installed_name));
        if (list_names.length > 0) {
            this._on_progress(`Removing skills ${list_names.join(", ")}`);
            await this._skills_runner.remove({
                list_names,
                is_global: this._scope.is_global,
                cwd: this._scope.root,
            });
        }
        return list_names;
    }

    private _forget_dependent(name: string): void {
        for (const entry of this._lock.map_entries.values()) {
            entry.list_required_by = entry.list_required_by.filter((dependent) => dependent !== name);
        }
    }

    private _note_dependent(options: { entry: LockEntry | undefined; dependency_of: string | undefined }): void {
        if (
            options.entry !== undefined
            && options.dependency_of !== undefined
            && !options.entry.list_required_by.includes(options.dependency_of)
        ) {
            options.entry.list_required_by.push(options.dependency_of);
        }
    }

    private static _is_direct(options: {
        existing: LockEntry | undefined;
        dependency_of: string | undefined;
        is_update: boolean;
    }): boolean {
        if (options.dependency_of !== undefined) {
            return options.existing?.is_direct ?? false;
        }
        return options.is_update ? (options.existing?.is_direct ?? true) : true;
    }

    private static _same_identity(options: { entry: LockEntry; source: Source }): boolean {
        return (
            options.entry.url === options.source.location
            && options.entry.subpath === options.source.subpath
            && options.entry.ref === options.source.ref
        );
    }

    private static _outcome(options: { entry: LockEntry; status: InstallStatus }): InstallOutcome {
        return {
            entry: options.entry,
            status: options.status,
            previous_commit: options.status === "installed" ? undefined : options.entry.commit,
            list_skills_installed: [],
            list_skills_removed: [],
        };
    }

    /**
     * A commit shortened for people.
     *
     * @param commit - the full hash, or undefined outside git
     * @returns its first seven characters, or `no commit`
     */
    static short_commit(commit: string | undefined): string {
        return commit === undefined ? "no commit" : commit.slice(0, Installer.SHORT_COMMIT_LENGTH);
    }

    /** How many characters of a commit hash people are shown. */
    static readonly SHORT_COMMIT_LENGTH = 7;
}
