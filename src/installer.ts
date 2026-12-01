import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunaChecker } from "./checker.js";
import { ConflictError, ManifestError, NotFoundError } from "./errors.js";
import type { Git } from "./git.js";
import { type InstallKind, type LockEntry, LockFile, type LockedSkill } from "./lock.js";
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
    skills_unread_reason: string | undefined;
}

/** Installs, updates and removes the cookbooks of one scope, keeping its lock file. */
export class Installer {
    private static readonly _TEMP_PREFIX = "cookbooks-";
    private static readonly _STAGING_PREFIX = ".staging-";
    private static readonly _GIT_DIR = ".git";
    private static readonly _SET_EXCLUDED_NAMES = new Set([Installer._GIT_DIR]);

    private readonly _scope: Scope;
    private readonly _git: Git;
    private readonly _skills_runner: SkillsRunner;
    private readonly _checker: RunaChecker;
    private readonly _parser: SourceParser;
    private readonly _on_progress: (message: string) => void;
    private readonly _lock: LockFile;

    /**
     * @param options - the scope, the git client, the skills runner, the checker that reads which
     *     skills a cookbook references, the parser for dependency sources and where progress lines go
     */
    constructor(options: {
        scope: Scope;
        git: Git;
        skills_runner: SkillsRunner;
        checker: RunaChecker;
        parser: SourceParser;
        on_progress: (message: string) => void;
    }) {
        this._scope = options.scope;
        this._git = options.git;
        this._skills_runner = options.skills_runner;
        this._checker = options.checker;
        this._parser = options.parser;
        this._on_progress = options.on_progress;
        this._lock = LockFile.read(options.scope.lock_path);
    }

    /** The lock entries of this scope, by name. */
    get map_entries(): ReadonlyMap<string, LockEntry> {
        return this._lock.map_entries;
    }

    /**
     * Install a cookbook, its dependencies beside it and the skills each brings. A repository root
     * from git is installed as the repository itself, a folder inside one as a copy, and a local
     * directory as a copy or, when linked, as a symbolic link to it.
     *
     * @param options - where the cookbook comes from, whether to link a local directory instead of
     *     copying it, and whether to replace an installed repository that holds local work
     * @returns one outcome per cookbook touched, the one asked for first
     * @throws ConflictError when an installed repository it replaces holds local work and `is_forced` is false
     */
    async add(options: { source: Source; is_linked: boolean; is_forced: boolean }): Promise<InstallOutcome[]> {
        const list_outcomes: InstallOutcome[] = [];
        await this._install({
            source: options.source,
            install: Installer.install_kind({ source: options.source, is_linked: options.is_linked }),
            dependency_of: undefined,
            expected_name: undefined,
            is_update: false,
            is_forced: options.is_forced,
            set_visiting: new Set(),
            list_outcomes,
        });
        return list_outcomes;
    }

    /**
     * Move cookbooks to the newest commit of their recorded ref, or of a new one. A repository is
     * fetched and moved in place, a copy is fetched and copied again, and a link only has its skills
     * synced.
     *
     * @param options - the cookbook to update, every one when undefined, the ref to move it to, and
     *     whether to discard a repository's uncommitted changes
     * @returns one outcome per cookbook touched
     * @throws NotFoundError when the named cookbook is not installed in this scope
     * @throws ConflictError when a repository has uncommitted changes and `is_forced` is false
     */
    async update(options: {
        name: string | undefined;
        ref: string | undefined;
        is_forced: boolean;
    }): Promise<InstallOutcome[]> {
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
                    ref: entry.install === "link" || entry.install === "authored" ? undefined : options.ref ?? entry.ref,
                },
                install: entry.install,
                dependency_of: undefined,
                expected_name: entry.name,
                is_update: true,
                is_forced: options.is_forced,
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
     * A linked cookbook loses only its link, never the directory it points at.
     *
     * @param options - the cookbook's name and whether to remove it though others depend on it or a
     *     repository among the removed holds local work
     * @returns what was removed
     * @throws NotFoundError when it is not installed in this scope
     * @throws ConflictError when another cookbook depends on it, or a repository to remove holds
     *     uncommitted changes, untracked files or unpushed commits, and `is_forced` is false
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
        if (!options.is_forced) {
            for (const removed of list_removed) {
                if (removed.install !== "authored") {
                    await this._require_disposable({ name: removed.name, dir: removed.path });
                }
            }
        }
        const list_skills_removed = await this._remove_skills_of(list_removed);
        for (const removed of list_removed) {
            if (removed.install !== "authored") {
                Installer._delete_install(removed.path);
            }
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
        install: InstallKind;
        dependency_of: string | undefined;
        expected_name: string | undefined;
        is_update: boolean;
        is_forced: boolean;
        set_visiting: Set<string>;
        list_outcomes: InstallOutcome[];
    }): Promise<void> {
        const temp_dir = this._make_temp_dir(options.install);
        try {
            const in_place = this._in_place_repository(options);
            const fetched = in_place === undefined
                ? await this._fetch({ source: options.source, temp_dir })
                : await this._move_in_place({ entry: in_place, ref: options.source.ref, is_forced: options.is_forced });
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
                && options.install !== "link"
                && existing.install !== "authored"
                && existing.install === options.install
                && fetched.commit !== undefined
                && fetched.commit === existing.commit
                && options.source.ref === existing.ref
                && (
                    fetched.skills_unread_reason !== undefined
                    || Installer._same_skill_folders({ list_a: fetched.list_skills, list_b: existing.list_skills })
                )
            );
            if (is_unchanged && existing !== undefined) {
                this._on_progress(`${name} is up to date at ${Installer.short_commit(existing.commit)}`);
                options.list_outcomes.push(Installer._outcome({ entry: existing, status: "unchanged" }));
                await this._install_dependencies({
                    fetched,
                    parent: existing,
                    source: options.source,
                    is_forced: options.is_forced,
                    set_visiting: options.set_visiting,
                    list_outcomes: options.list_outcomes,
                });
                return;
            }
            const target = in_place?.path ?? this._scope.install_dir(name);
            const install = Installer._is_authored_at({ source: options.source, target }) ? "authored" : options.install;
            if (in_place === undefined && install !== "authored") {
                await this._place({
                    from: fetched.dir,
                    to: target,
                    name,
                    install: options.install,
                    is_forced: options.is_forced,
                });
            }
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
                install,
                url: options.source.location,
                subpath: options.source.subpath,
                ref: options.source.ref,
                commit: fetched.commit,
                path: target,
                scope: this._scope.kind,
                is_direct: Installer._is_direct({ existing, dependency_of: options.dependency_of, is_update: options.is_update }),
                list_required_by: [...set_required_by],
                list_skills: fetched.skills_unread_reason === undefined ? fetched.list_skills : existing?.list_skills ?? [],
                installed_at: existing?.installed_at ?? now,
                updated_at: now,
            };
            this._lock.map_entries.set(name, entry);
            this._lock.write();
            this._on_progress(
                `${existing === undefined ? "Installed" : "Updated"} ${name} ${entry.version}`
                + ` (${Installer.short_commit(entry.commit)}, ${entry.install}) in ${target}`,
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
                is_forced: options.is_forced,
                set_visiting: options.set_visiting,
                list_outcomes: options.list_outcomes,
            });
            if (fetched.skills_unread_reason === undefined) {
                await this._sync_skills({
                    entry,
                    previous: existing,
                    do_reinstall_unchanged: !options.is_update,
                    outcome,
                });
            }
        } finally {
            fs.rmSync(temp_dir, { recursive: true, force: true });
        }
    }

    private _make_temp_dir(install: InstallKind): string {
        if (install !== "repository") {
            return fs.mkdtempSync(path.join(os.tmpdir(), Installer._TEMP_PREFIX));
        }
        fs.mkdirSync(this._scope.cookbooks_dir, { recursive: true });
        return fs.mkdtempSync(path.join(this._scope.cookbooks_dir, Installer._STAGING_PREFIX));
    }

    private _in_place_repository(options: {
        source: Source;
        install: InstallKind;
        expected_name: string | undefined;
        is_update: boolean;
    }): LockEntry | undefined {
        if (!options.is_update || options.install !== "repository" || options.expected_name === undefined) {
            return undefined;
        }
        const existing = this._lock.map_entries.get(options.expected_name);
        if (
            existing === undefined
            || existing.install !== "repository"
            || existing.url !== options.source.location
            || !Installer._is_repository_dir(existing.path)
        ) {
            return undefined;
        }
        return existing;
    }

    private async _move_in_place(options: {
        entry: LockEntry;
        ref: string | undefined;
        is_forced: boolean;
    }): Promise<FetchedCookbook> {
        if (!options.is_forced) {
            const list_changed = await this._git.changed_files(options.entry.path);
            if (list_changed.length > 0) {
                throw new ConflictError(
                    `${options.entry.name} has uncommitted changes in ${list_changed.join(", ")}; `
                    + "commit or stash them, or pass --force to discard them",
                );
            }
        }
        this._on_progress(`Fetching ${options.entry.name} from ${options.entry.url}${options.ref === undefined ? "" : `@${options.ref}`}`);
        const commit = await this._git.move_to_ref({
            dir: options.entry.path,
            ref: options.ref,
            is_forced: options.is_forced,
        });
        return this._read_cookbook({ dir: options.entry.path, commit, is_git: true });
    }

    private async _install_dependencies(step: {
        fetched: FetchedCookbook;
        parent: LockEntry;
        source: Source;
        is_forced: boolean;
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
                install: Installer.install_kind({
                    source: dependency_source,
                    is_linked: spec.kind === "path" && step.parent.install === "link",
                }),
                dependency_of: step.parent.name,
                expected_name: dependency_name,
                is_update: false,
                is_forced: step.is_forced,
                set_visiting: step.set_visiting,
                list_outcomes: step.list_outcomes,
            });
        }
        const list_dropped = [...this._lock.map_entries.values()].filter((entry) => (
            entry.list_required_by.includes(step.parent.name) && !set_wanted.has(entry.name)
        ));
        for (const dropped of list_dropped) {
            const list_remaining = dropped.list_required_by.filter((name) => name !== step.parent.name);
            const list_removed = !dropped.is_direct && list_remaining.length === 0
                ? this._collect_removals([dropped.name])
                : [];
            if (!step.is_forced) {
                for (const removed of list_removed) {
                    if (removed.install !== "authored") {
                        await this._require_disposable({ name: removed.name, dir: removed.path });
                    }
                }
            }
            dropped.list_required_by = list_remaining;
            if (list_removed.length === 0) {
                continue;
            }
            await this._remove_skills_of(list_removed);
            for (const removed of list_removed) {
                if (removed.install === "authored") {
                    continue;
                }
                Installer._delete_install(removed.path);
                this._lock.map_entries.delete(removed.name);
                this._on_progress(`Removed ${removed.name}, which ${step.parent.name} no longer needs`);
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
        return this._read_cookbook({ dir, commit, is_git });
    }

    private async _read_cookbook(options: {
        dir: string;
        commit: string | undefined;
        is_git: boolean;
    }): Promise<FetchedCookbook> {
        const manifest = Manifest.read(options.dir);
        for (const warning of manifest.list_warnings) {
            this._on_progress(`warning: ${warning}`);
        }
        const imported = await this._checker.skills(options.dir);
        if (imported.status === "unavailable") {
            this._on_progress(
                `warning: ${manifest.name}'s skills were not installed: ${imported.reason}`
                + `; run cookbooks update ${manifest.name} once runa-cc can read them`,
            );
            return {
                dir: options.dir,
                commit: options.commit,
                manifest,
                list_skills: [],
                skills_unread_reason: imported.reason,
            };
        }
        const list_skills: LockedSkill[] = [];
        for (const skill of imported.list_skills) {
            const skill_dir = path.join(options.dir, skill.folder);
            if (!SkillFolder.is_skill(skill_dir)) {
                throw new ManifestError(
                    `skill ${skill.name} of ${manifest.name}: no ${SkillFolder.SKILL_FILE} in ${skill.folder}`
                    + " (is its submodule checked out?)",
                );
            }
            list_skills.push({
                name: skill.name,
                installed_name: SkillFolder.installed_name(skill_dir),
                folder: skill.folder,
                commit: options.is_git ? await this._git.head_commit(skill_dir) : undefined,
                tree: options.is_git ? await this._git.tree_of(skill_dir) : undefined,
            });
        }
        return {
            dir: options.dir,
            commit: options.commit,
            manifest,
            list_skills,
            skills_unread_reason: undefined,
        };
    }

    private async _place(options: {
        from: string;
        to: string;
        name: string;
        install: InstallKind;
        is_forced: boolean;
    }): Promise<void> {
        const from = path.resolve(options.from);
        const to = path.resolve(options.to);
        if (from === to || (options.install === "copy" && to.startsWith(`${from}${path.sep}`))) {
            throw new ConflictError(`cannot install ${from} into itself`);
        }
        if (!options.is_forced) {
            await this._require_disposable({ name: options.name, dir: to });
        }
        Installer._delete_install(to);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        switch (options.install) {
            case "repository":
                fs.renameSync(from, to);
                break;
            case "link":
                fs.symlinkSync(from, to, "dir");
                break;
            case "copy":
                fs.cpSync(from, to, {
                    recursive: true,
                    filter: (source_path) => !Installer._SET_EXCLUDED_NAMES.has(path.basename(source_path)),
                });
                break;
        }
    }

    /** Refuse to delete a repository install holding changes, untracked files or commits found nowhere else. */
    private async _require_disposable(options: { name: string; dir: string }): Promise<void> {
        if (!Installer._is_repository_dir(options.dir)) {
            return;
        }
        const list_changed = await this._git.changed_files(options.dir);
        const list_untracked = await this._git.untracked_files(options.dir);
        const unpushed_count = await this._git.unpushed_commit_count(options.dir);
        const list_reasons = [
            ...(list_changed.length > 0 ? [`uncommitted changes in ${list_changed.join(", ")}`] : []),
            ...(list_untracked.length > 0 ? [`untracked files ${list_untracked.join(", ")}`] : []),
            ...(unpushed_count > 0 ? [`${unpushed_count} commit${unpushed_count === 1 ? "" : "s"} on no remote branch or tag`] : []),
        ];
        if (list_reasons.length > 0) {
            throw new ConflictError(
                `${options.name} in ${options.dir} has ${list_reasons.join("; ")}; pass --force to delete them`,
            );
        }
    }

    private async _sync_skills(options: {
        entry: LockEntry;
        previous: LockEntry | undefined;
        do_reinstall_unchanged: boolean;
        outcome: InstallOutcome;
    }): Promise<void> {
        const map_previous = new Map((options.previous?.list_skills ?? []).map((skill) => [skill.folder, skill]));
        for (const skill of options.entry.list_skills) {
            const previous_skill = map_previous.get(skill.folder);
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

    /** Whether a local cookbook already sits in its own install directory, made there by the user. */
    private static _is_authored_at(options: { source: Source; target: string }): boolean {
        if (options.source.type !== "local") {
            return false;
        }
        const target_stats = fs.lstatSync(options.target, { throwIfNoEntry: false });
        if (target_stats === undefined || target_stats.isSymbolicLink()) {
            return false;
        }
        return fs.realpathSync(path.resolve(options.source.location)) === fs.realpathSync(path.resolve(options.target));
    }

    /** Delete an install directory, or only the link when it is one. */
    private static _delete_install(dir: string): void {
        const stats = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (stats === undefined) {
            return;
        }
        if (stats.isSymbolicLink()) {
            fs.unlinkSync(dir);
            return;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }

    /** Whether a directory, not a link to one, is the root of a git repository. */
    private static _is_repository_dir(dir: string): boolean {
        const stats = fs.lstatSync(dir, { throwIfNoEntry: false });
        return stats !== undefined && stats.isDirectory() && fs.existsSync(path.join(dir, Installer._GIT_DIR));
    }

    /**
     * How a cookbook from a source is installed: a repository root from git as the repository, a folder
     * inside one as a copy, and a local directory as a copy, or as a link when asked.
     *
     * @param options - the source, and whether a local directory is to be linked
     * @returns the install kind
     */
    static install_kind(options: { source: Source; is_linked: boolean }): InstallKind {
        if (options.source.type === "local") {
            return options.is_linked ? "link" : "copy";
        }
        return options.source.subpath === undefined ? "repository" : "copy";
    }

    /**
     * Whether a repository install's tracked files differ from its HEAD.
     *
     * @param options - the lock entry and the git client
     * @returns true or false for a repository or authored install, undefined for a copy, a link, or a
     *     directory gone
     */
    static async is_dirty(options: { entry: LockEntry; git: Git }): Promise<boolean | undefined> {
        const is_git_install = options.entry.install === "repository" || options.entry.install === "authored";
        if (!is_git_install || !Installer._is_repository_dir(options.entry.path)) {
            return undefined;
        }
        return (await options.git.changed_files(options.entry.path)).length > 0;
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

    private static _same_skill_folders(options: { list_a: LockedSkill[]; list_b: LockedSkill[] }): boolean {
        const list_a = options.list_a.map((skill) => skill.folder).sort();
        const list_b = options.list_b.map((skill) => skill.folder).sort();
        return list_a.length === list_b.length && list_a.every((folder, index) => folder === list_b[index]);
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
