import fs from "node:fs";
import path from "node:path";
import { ConflictError, ManifestError, UsageError } from "./errors.js";
import type { Git } from "./git.js";
import { Manifest } from "./manifest.js";
import { SkillFolder } from "./skills_runner.js";
import { type Source, SourceParser } from "./source.js";

/** A skill added to a cookbook. */
export interface SkillAddOutcome {
    /** Its key under `[skills]`. */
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

/** A skill removed from a cookbook. */
export interface SkillRemoveOutcome {
    /** Its key under `[skills]`. */
    name: string;
    /** Its folder from the cookbook root. */
    folder: string;
    /** The submodule removed with it, undefined when other skills still use it or it was not one. */
    removed_submodule: string | undefined;
}

/** Adds and removes the skills a cookbook brings: a git submodule under `skills/` and a `[skills]` entry. */
export class CookbookSkills {
    /** The folder skill submodules live under. */
    static readonly SKILLS_DIR = "skills";

    private readonly _git: Git;

    /** @param git - the git client */
    constructor(git: Git) {
        this._git = git;
    }

    /**
     * Add a skill's repository as a submodule pinned at a ref, and declare the skill.
     *
     * @param options - the cookbook's root, the skill's repository, the folder inside it and the name
     * @returns what was added
     * @throws UsageError when the cookbook is not in a git repository
     * @throws ManifestError when the folder holds no SKILL.md
     * @throws ConflictError when a skill of that name is already declared
     */
    async add(options: {
        cookbook_dir: string;
        source: Source;
        folder: string | undefined;
        name: string | undefined;
    }): Promise<SkillAddOutcome> {
        const manifest_file = path.join(options.cookbook_dir, Manifest.MANIFEST_FILE);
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
            const name = options.name ?? SkillFolder.installed_name(skill_dir);
            const text = fs.readFileSync(manifest_file, "utf8");
            fs.writeFileSync(manifest_file, Manifest.with_skill({ text, name, folder }));
            await this._git.run({ cwd: options.cookbook_dir, list_args: ["add", Manifest.MANIFEST_FILE] });
            return {
                name,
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
     * Remove a skill's `[skills]` entry, and its submodule when no other skill uses it.
     *
     * @param options - the cookbook's root and the skill's name
     * @returns what was removed
     * @throws NotFoundError when no skill of that name is declared
     */
    async remove(options: { cookbook_dir: string; name: string }): Promise<SkillRemoveOutcome> {
        const manifest_file = path.join(options.cookbook_dir, Manifest.MANIFEST_FILE);
        const text = fs.readFileSync(manifest_file, "utf8");
        const new_text = Manifest.without_skill({ text, name: options.name });
        const manifest = Manifest.read(options.cookbook_dir);
        const folder = manifest.map_skills.get(options.name) ?? "";
        fs.writeFileSync(manifest_file, new_text);
        const list_segments = folder.split("/");
        const submodule = list_segments[0] === CookbookSkills.SKILLS_DIR && list_segments.length > 1
            ? list_segments.slice(0, 2).join("/")
            : undefined;
        const remaining = Manifest.parse({ text: new_text, origin: manifest_file });
        const is_shared = submodule !== undefined && [...remaining.map_skills.values()].some((other) => (
            other === submodule || other.startsWith(`${submodule}/`)
        ));
        const is_submodule = submodule !== undefined && fs.existsSync(path.join(options.cookbook_dir, submodule, ".git"));
        const is_git = await this._git.is_work_tree(options.cookbook_dir);
        let removed_submodule: string | undefined = undefined;
        if (submodule !== undefined && is_submodule && !is_shared && is_git) {
            await this._drop_submodule({ cookbook_dir: options.cookbook_dir, submodule });
            removed_submodule = submodule;
        }
        if (is_git) {
            await this._git.run({ cwd: options.cookbook_dir, list_args: ["add", Manifest.MANIFEST_FILE] });
        }
        return {
            name: options.name,
            folder,
            removed_submodule,
        };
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
