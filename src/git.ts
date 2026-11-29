import path from "node:path";
import { GitError } from "./errors.js";
import { ProcessRunner } from "./process_runner.js";

/** The git command line, run without a shell and never prompting for credentials. */
export class Git {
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
     * @param options - the directory and the arguments after `git`
     * @returns git's standard output, trimmed
     * @throws GitError when git exits non-zero
     */
    async run(options: { cwd: string; list_args: readonly string[] }): Promise<string> {
        const result = await ProcessRunner.run({
            command: "git",
            list_args: options.list_args,
            cwd: options.cwd,
            env: this._env,
        });
        if (result.exit_code !== 0) {
            const detail = result.stderr.trim() || result.stdout.trim();
            throw new GitError(`git ${options.list_args.join(" ")} failed: ${detail}`);
        }
        return result.stdout.trim();
    }

    /**
     * Clone a repository, check out a ref and bring in every submodule at its pinned commit.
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
            await this.run({
                cwd: options.dest,
                list_args: ["checkout", "--quiet", options.ref, "--"],
            });
        }
        await this.run({
            cwd: options.dest,
            list_args: ["submodule", "update", "--init", "--recursive", "--quiet"],
        });
        return this.head_commit(options.dest);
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
}
