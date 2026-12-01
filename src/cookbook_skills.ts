import fs from "node:fs";
import path from "node:path";
import type { RunaChecker } from "./checker.js";
import { ConflictError, ManifestError, NotFoundError, UsageError } from "./errors.js";
import type { Git } from "./git.js";
import { Manifest } from "./manifest.js";
import { SkillFolder } from "./skills_runner.js";
import { type Source, SourceParser } from "./source.js";

/** A skill added to a cookbook. */
export interface SkillAddOutcome {
    /** Its name: its SKILL.md `name`, else its folder's. */
    name: string;
    /** Its folder from the cookbook root. */
    folder: string;
    /** The submodule holding it, from the cookbook root. */
    submodule: string;
    /** The repository the submodule clones. */
    url: string;
    /** The ref checked out, undefined for the default branch. */
    ref: string | undefined;
    /** The commit the submodule is pinned at. */
    commit: string;
}

/** A skill submodule removed from a cookbook. */
export interface SkillRemoveOutcome {
    /** The submodule removed, from the cookbook root. */
    submodule: string;
    /** Why no check was made that no module still declares a skill in it, undefined when one was. */
    unchecked_reason: string | undefined;
}

/**
 * Adds and removes the skills a cookbook brings, each a git submodule under `skills/`. A module
 * declares a skill by its folder, as `name = Skill("./path")`; runa-cc lists the folders a cookbook's
 * modules declare.
 */
export class CookbookSkills {
    /** The folder skill submodules live under. */
    static readonly SKILLS_DIR = "skills";

    private readonly _git: Git;
    private readonly _checker: RunaChecker;

    /** @param options - the git client, and the checker that reads which skills a cookbook declares */
    constructor(options: { git: Git; checker: RunaChecker }) {
        this._git = options.git;
        this._checker = options.checker;
    }

    /**
     * Add a skill's repository as a submodule pinned at a ref, for the cookbook's modules to declare.
     *
     * @param options - the cookbook's root, the skill's repository and the folder inside it
     * @returns what was added
     * @throws UsageError when the cookbook is not in a git repository
     * @throws ManifestError when the folder holds no SKILL.md
     * @throws ConflictError when `skills/<repo>` exists and is not a submodule
     */
    async add(options: {
        cookbook_dir: string;
        source: Source;
        folder: string | undefined;
    }): Promise<SkillAddOutcome> {
        Manifest.read(options.cookbook_dir);
        await this._require_git(options.cookbook_dir);
        const repository = SourceParser.repository_name(options.source.location);
        const submodule = path.posix.join(CookbookSkills.SKILLS_DIR, repository);
        const submodule_dir = path.join(options.cookbook_dir, submodule);
        const is_new = !fs.existsSync(submodule_dir);
        if (is_new) {
            await this._git.run({
                cwd: options.cookbook_dir,
                list_args: ["submodule", "add", "--quiet", options.source.location, submodule],
            });
        } else if (!fs.existsSync(path.join(submodule_dir, ".git"))) {
            throw new ConflictError(`${submodule} exists and is not a submodule`);
        }
        try {
            if (options.source.ref !== undefined) {
                if (!is_new) {
                    await this._git.run({ cwd: submodule_dir, list_args: ["fetch", "--quiet", "--tags", "origin"] });
                }
                await this._git.run({ cwd: submodule_dir, list_args: ["checkout", "--quiet", options.source.ref, "--"] });
                await this._git.run({ cwd: options.cookbook_dir, list_args: ["add", submodule] });
            }
            const inner = SourceParser.normalize_subpath(options.folder ?? options.source.subpath ?? "");
            const folder = inner === "" ? submodule : path.posix.join(submodule, inner);
            const skill_dir = path.join(options.cookbook_dir, folder);
            if (!SkillFolder.is_skill(skill_dir)) {
                throw new ManifestError(`no ${SkillFolder.SKILL_FILE} in ${folder}; pass --path <folder in the repository>`);
            }
            return {
                name: SkillFolder.installed_name(skill_dir),
                folder,
                submodule,
                url: options.source.location,
                ref: options.source.ref,
                commit: await this._git.head_commit(submodule_dir),
            };
        } catch (err: unknown) {
            if (is_new) {
                await this._drop_submodule({ cookbook_dir: options.cookbook_dir, submodule });
            }
            throw err;
        }
    }

    /**
     * Remove a skill submodule, refused while runa-cc lists a skill folder inside it that a module
     * declares; when runa-cc cannot say, it is removed unchecked.
     *
     * @param options - the cookbook's root and the submodule, as `skills/<repo>` or `<repo>`
     * @returns what was removed
     * @throws UsageError when the cookbook is not in a git repository or the name is not one submodule
     * @throws NotFoundError when `skills/<repo>` is not a submodule
     * @throws ConflictError when a module still declares a skill folder inside it
     */
    async remove(options: { cookbook_dir: string; submodule: string }): Promise<SkillRemoveOutcome> {
        Manifest.read(options.cookbook_dir);
        await this._require_git(options.cookbook_dir);
        const submodule = CookbookSkills.submodule_path(options.submodule);
        if (!fs.existsSync(path.join(options.cookbook_dir, submodule, ".git"))) {
            throw new NotFoundError(`${submodule} is not a skill submodule of ${options.cookbook_dir}`);
        }
        const result = await this._checker.skills(options.cookbook_dir);
        if (result.status === "ok") {
            const list_used = result.list_skills
                .map((skill) => skill.folder)
                .filter((folder) => folder === submodule || folder.startsWith(`${submodule}/`));
            if (list_used.length > 0) {
                throw new ConflictError(
                    `the cookbook's modules still declare ${list_used.join(", ")}; remove those Skill declarations first`,
                );
            }
        }
        await this._drop_submodule({ cookbook_dir: options.cookbook_dir, submodule });
        return {
            submodule,
            unchecked_reason: result.status === "unavailable" ? result.reason : undefined,
        };
    }

    /**
     * The global a module at the cookbook's root declares a skill with, named after the skill.
     *
     * @param options - the skill's name and its folder from the cookbook root
     * @returns the declaration, such as `frontend_design = Skill("./skills/skills/skills/frontend-design")`
     */
    static declaration(options: { name: string; folder: string }): string {
        const words = options.name
            .toLowerCase()
            .replace(/[^a-z0-9_]+/g, "_")
            .replace(/^_+|_+$/g, "");
        const alias = /^[a-z_]/.test(words) ? words : `skill_${words}`;
        return `${alias} = Skill(${JSON.stringify(`./${options.folder}`)})`;
    }

    /**
     * The submodule a `skill remove` argument names.
     *
     * @param name - `skills/<repo>` or `<repo>`, with or without a leading `./` or a trailing `/`
     * @returns `skills/<repo>`
     * @throws UsageError when it names no single folder under `skills/`
     */
    static submodule_path(name: string): string {
        const normalized = SourceParser.normalize_subpath(name);
        const list_segments = normalized.split("/");
        const repository = list_segments[0] === CookbookSkills.SKILLS_DIR ? list_segments.slice(1) : list_segments;
        const first = repository[0];
        if (repository.length !== 1 || first === undefined || first === "" || first === "." || first === "..") {
            throw new UsageError(`${name} is not a skill submodule; name it as ${CookbookSkills.SKILLS_DIR}/<repo>`);
        }
        return path.posix.join(CookbookSkills.SKILLS_DIR, first);
    }

    private async _require_git(cookbook_dir: string): Promise<void> {
        if (!(await this._git.is_work_tree(cookbook_dir))) {
            throw new UsageError(`${cookbook_dir} is not in a git repository; run git init first`);
        }
    }

    private async _drop_submodule(options: { cookbook_dir: string; submodule: string }): Promise<void> {
        const prefix = await this._git.run({ cwd: options.cookbook_dir, list_args: ["rev-parse", "--show-prefix"] });
        const git_dir = path.resolve(
            options.cookbook_dir,
            await this._git.run({ cwd: options.cookbook_dir, list_args: ["rev-parse", "--git-common-dir"] }),
        );
        await this._git.run({
            cwd: options.cookbook_dir,
            list_args: ["submodule", "deinit", "--force", "--quiet", "--", options.submodule],
        });
        await this._git.run({
            cwd: options.cookbook_dir,
            list_args: ["rm", "--force", "--quiet", "--", options.submodule],
        });
        fs.rmSync(path.join(git_dir, "modules", `${prefix}${options.submodule}`), { recursive: true, force: true });
    }
}
