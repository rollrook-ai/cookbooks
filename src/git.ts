import path from "node:path";
import { ConflictError, GitError } from "./errors.js";
import { ProcessRunner } from "./process_runner.js";

/** The git command line, run without a shell and never prompting for credentials. */
export class Git {
    private static readonly _STATUS_UNTRACKED = "??";
    private static readonly _STATUS_PATH_OFFSET = 3;
    private static readonly _STATUS_RENAME = " -> ";
    private static readonly _REMOTE_PREFIX = "origin/";

    private readonly _env: NodeJS.ProcessEnv;

    /** @param env - the environment git runs in */
    constructor(env: NodeJS.ProcessEnv) {
        this._env = {
            ...env,
            GIT_TERMINAL_PROMPT: "0",
        };
    }

    /**
     * Run one git command.
     *
     * @param options - the directory, the arguments after `git`, and variables added to git's environment
     * @returns git's standard output, trimmed
     * @throws GitError when git exits non-zero
     */
    async run(options: { cwd: string; list_args: readonly string[]; map_env?: NodeJS.ProcessEnv }): Promise<string> {
        return (await this._run_untrimmed(options)).trim();
    }

    /**
     * Clone a repository, check out a ref and bring in every submodule at its pinned commit,
     * shallow where .gitmodules asks for it. A branch is checked out as that branch tracking origin;
     * a tag or commit is checked out detached.
     *
     * @param options - the url, the directory to create and the ref, the default branch when undefined
     * @returns the commit checked out
     */
    async clone(options: { url: string; dest: string; ref: string | undefined }): Promise<string> {
        await this.run({
            cwd: path.dirname(options.dest),
            list_args: ["clone", "--quiet", options.url, options.dest],
        });
        if (options.ref !== undefined) {
            await this._check_out({ dir: options.dest, ref: options.ref, is_forced: true });
        }
        await this.update_submodules({ dir: options.dest, is_forced: false });
        return this.head_commit(options.dest);
    }

    /**
     * Fetch a clone's origin and move it to the newest commit of a ref, keeping local work: a branch is
     * fast-forwarded, so commits not yet pushed stay, and a tag or commit is checked out detached.
     *
     * @param options - the clone, the ref (origin's default branch when undefined), and whether to
     *     discard the local changes and commits that stand in the way
     * @returns the commit checked out
     * @throws ConflictError when local commits stand in the way and `is_forced` is false
     */
    async move_to_ref(options: { dir: string; ref: string | undefined; is_forced: boolean }): Promise<string> {
        await this.run({
            cwd: options.dir,
            list_args: ["fetch", "--quiet", "--tags", "--force", "--prune", "--recurse-submodules=no", "origin"],
        });
        const ref = options.ref ?? await this._default_branch(options.dir);
        await this._check_out({ dir: options.dir, ref, is_forced: options.is_forced });
        await this.update_submodules({ dir: options.dir, is_forced: options.is_forced });
        return this.head_commit(options.dir);
    }

    /**
     * Bring every submodule to its pinned commit, cloning missing ones shallow where .gitmodules asks for it.
     *
     * @param options - the repository, and whether to discard local changes in the submodules
     */
    async update_submodules(options: { dir: string; is_forced: boolean }): Promise<void> {
        await this.run({
            cwd: options.dir,
            list_args: [
                "submodule",
                "update",
                "--init",
                "--recursive",
                "--recommend-shallow",
                "--quiet",
                ...(options.is_forced ? ["--force"] : []),
            ],
        });
    }

    /**
     * The tracked files of a work tree that differ from HEAD, submodules whose commit or content moved included.
     *
     * @param dir - the work tree
     * @returns their paths from the work tree's root, empty when it is clean
     */
    async changed_files(dir: string): Promise<string[]> {
        return (await this._status_lines({ dir, list_args: ["--untracked-files=no"] }))
            .map((line) => Git._status_path(line));
    }

    /**
     * The files of a work tree that git neither tracks nor ignores, outside its submodules.
     *
     * @param dir - the work tree
     * @returns their paths from the work tree's root
     */
    async untracked_files(dir: string): Promise<string[]> {
        return (await this._status_lines({ dir, list_args: ["--untracked-files=normal", "--ignore-submodules=all"] }))
            .filter((line) => line.startsWith(Git._STATUS_UNTRACKED))
            .map((line) => Git._status_path(line));
    }

    /**
     * How many commits of a clone's branches and HEAD are on no remote branch and no tag, so exist nowhere else.
     *
     * @param dir - the clone
     * @returns the number of such commits
     */
    async unpushed_commit_count(dir: string): Promise<number> {
        const count = await this.run({
            cwd: dir,
            list_args: ["rev-list", "--count", "--branches", "HEAD", "--not", "--remotes", "--tags"],
        });
        return Number.parseInt(count, 10);
    }

    /**
     * The commit checked out in the repository holding a directory.
     *
     * @param dir - any directory inside a work tree, a submodule's included
     * @returns the full commit hash
     */
    head_commit(dir: string): Promise<string> {
        return this.run({
            cwd: dir,
            list_args: ["rev-parse", "HEAD"],
        });
    }

    /**
     * The hash of a directory's tree at HEAD, which changes only when its content does.
     *
     * @param dir - a directory tracked in the repository holding it
     * @returns the tree hash
     */
    tree_of(dir: string): Promise<string> {
        return this.run({
            cwd: dir,
            list_args: ["rev-parse", "HEAD:./"],
        });
    }

    /**
     * Whether a directory lies inside a git work tree.
     *
     * @param dir - the directory
     * @returns true inside a work tree
     */
    async is_work_tree(dir: string): Promise<boolean> {
        try {
            return (await this.run({ cwd: dir, list_args: ["rev-parse", "--is-inside-work-tree"] })) === "true";
        } catch (err: unknown) {
            if (err instanceof GitError) {
                return false;
            }
            throw err;
        }
    }

    private async _run_untrimmed(options: {
        cwd: string;
        list_args: readonly string[];
        map_env?: NodeJS.ProcessEnv;
    }): Promise<string> {
        const result = await ProcessRunner.run({
            command: "git",
            list_args: options.list_args,
            cwd: options.cwd,
            env: options.map_env === undefined ? this._env : { ...this._env, ...options.map_env },
        });
        if (result.exit_code !== 0) {
            const detail = result.stderr.trim() || result.stdout.trim();
            throw new GitError(`git ${options.list_args.join(" ")} failed: ${detail}`);
        }
        return result.stdout;
    }

    private async _status_lines(options: { dir: string; list_args: readonly string[] }): Promise<string[]> {
        const stdout = await this._run_untrimmed({
            cwd: options.dir,
            list_args: ["status", "--porcelain", ...options.list_args],
        });
        return stdout.split("\n").filter((line) => line !== "");
    }

    private static _status_path(line: string): string {
        const file = line.slice(Git._STATUS_PATH_OFFSET);
        const rename_index = file.indexOf(Git._STATUS_RENAME);
        return rename_index < 0 ? file : file.slice(rename_index + Git._STATUS_RENAME.length);
    }

    private async _succeeds(options: { cwd: string; list_args: readonly string[] }): Promise<boolean> {
        try {
            await this.run(options);
            return true;
        } catch (err: unknown) {
            if (err instanceof GitError) {
                return false;
            }
            throw err;
        }
    }

    private async _default_branch(dir: string): Promise<string> {
        const list_candidates = [
            ["symbolic-ref", "--quiet", "--short", `refs/remotes/${Git._REMOTE_PREFIX}HEAD`],
            ["symbolic-ref", "--quiet", "--short", "HEAD"],
        ];
        for (const list_args of list_candidates) {
            try {
                const branch = await this.run({ cwd: dir, list_args });
                return branch.startsWith(Git._REMOTE_PREFIX) ? branch.slice(Git._REMOTE_PREFIX.length) : branch;
            } catch (err: unknown) {
                if (!(err instanceof GitError)) {
                    throw err;
                }
            }
        }
        throw new GitError(`${dir}: cannot tell origin's default branch; name a ref`);
    }

    private async _check_out(options: { dir: string; ref: string; is_forced: boolean }): Promise<void> {
        const remote_branch = `${Git._REMOTE_PREFIX}${options.ref}`;
        const is_branch = await this._succeeds({
            cwd: options.dir,
            list_args: ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote_branch}`],
        });
        if (!is_branch) {
            await this._check_out_detached(options);
            return;
        }
        const has_local_branch = await this._succeeds({
            cwd: options.dir,
            list_args: ["rev-parse", "--verify", "--quiet", `refs/heads/${options.ref}`],
        });
        if (options.is_forced || !has_local_branch) {
            await this.run({
                cwd: options.dir,
                list_args: ["checkout", "--quiet", "--force", "-B", options.ref, "--track", remote_branch, "--"],
            });
            return;
        }
        await this.run({ cwd: options.dir, list_args: ["checkout", "--quiet", options.ref, "--"] });
        const is_behind_or_level = await this._succeeds({
            cwd: options.dir,
            list_args: ["merge-base", "--is-ancestor", "HEAD", remote_branch],
        });
        const is_ahead = !is_behind_or_level && await this._succeeds({
            cwd: options.dir,
            list_args: ["merge-base", "--is-ancestor", remote_branch, "HEAD"],
        });
        if (!is_behind_or_level && !is_ahead) {
            throw new ConflictError(
                `${options.dir}: branch ${options.ref} and ${remote_branch} have diverged; `
                + "merge or rebase it, or pass --force to reset it to origin",
            );
        }
        if (is_behind_or_level) {
            await this.run({ cwd: options.dir, list_args: ["merge", "--quiet", "--ff-only", remote_branch] });
        }
    }

    private async _check_out_detached(options: { dir: string; ref: string; is_forced: boolean }): Promise<void> {
        const is_detached = !await this._succeeds({ cwd: options.dir, list_args: ["symbolic-ref", "--quiet", "HEAD"] });
        if (is_detached && !options.is_forced) {
            const count = await this.run({
                cwd: options.dir,
                list_args: ["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes", "--tags"],
            });
            if (Number.parseInt(count, 10) > 0) {
                throw new ConflictError(
                    `${options.dir}: the detached HEAD has commits on no branch or tag; `
                    + "put them on a branch, or pass --force to leave them",
                );
            }
        }
        await this.run({
            cwd: options.dir,
            list_args: ["checkout", "--quiet", ...(options.is_forced ? ["--force"] : []), "--detach", options.ref, "--"],
        });
    }
}
