import fs from "node:fs";
import path from "node:path";
import { SourceError } from "./errors.js";

/** How a cookbook is fetched: cloned from git, or copied from a directory on this machine. */
export type SourceType = "github" | "git" | "local";

/** Where a cookbook comes from, resolved from what the user typed. */
export interface Source {
    /** How it is fetched. */
    type: SourceType;
    /** The source as typed, without its `@ref`. */
    spec: string;
    /** The clone url for git sources, the absolute directory for local ones. */
    location: string;
    /** The folder inside the repository or directory that holds cookbook.toml, undefined for the root. */
    subpath: string | undefined;
    /** The tag, branch or commit to check out, undefined for the default branch. */
    ref: string | undefined;
}

/** Turns the source strings of `add` and `skill add` into a {@link Source}. */
export class SourceParser {
    /** The GitHub host `owner/repo` shorthand clones from. */
    static readonly GITHUB_BASE_DEFAULT = "https://github.com";
    private static readonly _PATTERN_SHORTHAND = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/.+)?$/;
    private static readonly _PATTERN_SCP = /^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+:.+$/;
    private static readonly _PATTERN_GITHUB_TREE = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/tree\/([^/]+)(?:\/(.+))?$/;
    private static readonly _GIT_SUFFIX = ".git";

    private readonly _cwd: string;
    private readonly _home: string;
    private readonly _github_base: string;

    /**
     * @param options - the directory relative paths start from, the home directory `~` names,
     *     and the GitHub base url shorthand sources clone from
     */
    constructor(options: { cwd: string; home: string; github_base?: string }) {
        this._cwd = options.cwd;
        this._home = options.home;
        this._github_base = (options.github_base ?? SourceParser.GITHUB_BASE_DEFAULT).replace(/\/+$/, "");
    }

    /**
     * Resolve a source string.
     *
     * @param text - `owner/repo`, `owner/repo/subpath`, a git url or a local path, each with an optional `@ref`
     * @returns the resolved source
     * @throws SourceError when the string names none of these
     */
    parse(text: string): Source {
        const trimmed = text.trim();
        if (trimmed === "") {
            throw new SourceError("empty source");
        }
        const whole_dir = this._existing_dir(trimmed);
        const split = whole_dir === undefined ? SourceParser.split_ref(trimmed) : { spec: trimmed, ref: undefined };
        const local_dir = whole_dir ?? this._local_dir(split.spec);
        if (local_dir !== undefined) {
            return {
                type: "local",
                spec: split.spec,
                location: local_dir,
                subpath: undefined,
                ref: split.ref,
            };
        }
        const tree_match = SourceParser._PATTERN_GITHUB_TREE.exec(split.spec);
        if (tree_match !== null) {
            const owner = tree_match[1] ?? "";
            const repo = tree_match[2] ?? "";
            return {
                type: "github",
                spec: split.spec,
                location: `${this._github_base}/${owner}/${repo}${SourceParser._GIT_SUFFIX}`,
                subpath: tree_match[4],
                ref: split.ref ?? tree_match[3],
            };
        }
        if (split.spec.includes("://") || SourceParser._PATTERN_SCP.test(split.spec)) {
            return {
                type: "git",
                spec: split.spec,
                location: split.spec,
                subpath: undefined,
                ref: split.ref,
            };
        }
        if (SourceParser._PATTERN_SHORTHAND.test(split.spec)) {
            const list_parts = split.spec.split("/");
            const owner = list_parts[0] ?? "";
            const repo = (list_parts[1] ?? "").replace(/\.git$/, "");
            const subpath = list_parts.slice(2).join("/");
            return {
                type: "github",
                spec: split.spec,
                location: `${this._github_base}/${owner}/${repo}${SourceParser._GIT_SUFFIX}`,
                subpath: subpath === "" ? undefined : SourceParser.normalize_subpath(subpath),
                ref: split.ref,
            };
        }
        throw new SourceError(`not a GitHub repository, git url or local directory: ${text}`);
    }

    /**
     * Resolve the `git` of a `[dependencies]` entry, which is always cloned, a path to a repository included.
     *
     * @param text - a git url, `owner/repo`, or a path to a repository
     * @returns the resolved source, without a ref
     * @throws SourceError when the string is empty
     */
    parse_git(text: string): Source {
        const trimmed = text.trim();
        if (trimmed === "") {
            throw new SourceError("empty git source");
        }
        const existing = this._existing_dir(trimmed);
        if (existing !== undefined) {
            return {
                type: "git",
                spec: trimmed,
                location: existing,
                subpath: undefined,
                ref: undefined,
            };
        }
        const source = this.parse(trimmed);
        return source.type === "local" ? { ...source, type: "git" } : { ...source, ref: undefined };
    }

    /**
     * Split `source@ref` into the source and the ref, leaving the `@` of `git@host:` alone.
     *
     * @param text - the source string
     * @returns the source and the ref, undefined when none is written
     */
    static split_ref(text: string): { spec: string; ref: string | undefined } {
        const at_index = text.lastIndexOf("@");
        if (
            at_index <= 0
            || at_index < text.lastIndexOf("/")
            || at_index < text.lastIndexOf(":")
        ) {
            return { spec: text, ref: undefined };
        }
        const ref = text.slice(at_index + 1);
        return { spec: text.slice(0, at_index), ref: ref === "" ? undefined : ref };
    }

    /**
     * Normalise a folder inside a repository, refusing one that climbs out of it.
     *
     * @param subpath - a relative path with `/` separators
     * @returns the path without `.` segments or trailing slashes
     * @throws SourceError when the path is absolute or leaves the repository
     */
    static normalize_subpath(subpath: string): string {
        const normalized = path.posix.normalize(subpath.replace(/\\/g, "/")).replace(/\/+$/, "");
        if (
            path.posix.isAbsolute(normalized)
            || normalized === ".."
            || normalized.startsWith("../")
        ) {
            throw new SourceError(`folder leaves its repository: ${subpath}`);
        }
        return normalized === "." ? "" : normalized;
    }

    /**
     * The name of the repository a git url or GitHub source points at.
     *
     * @param location - a clone url or directory
     * @returns its last path segment without `.git`
     */
    static repository_name(location: string): string {
        const last = location.replace(/\/+$/, "").split(/[/:]/).pop() ?? "";
        return last.endsWith(SourceParser._GIT_SUFFIX) ? last.slice(0, -SourceParser._GIT_SUFFIX.length) : last;
    }

    private _absolute(spec: string): string {
        const expanded = spec === "~" || spec.startsWith("~/") ? path.join(this._home, spec.slice(1)) : spec;
        return path.resolve(this._cwd, expanded);
    }

    private _existing_dir(spec: string): string | undefined {
        const absolute = this._absolute(spec);
        return fs.existsSync(absolute) && fs.statSync(absolute).isDirectory() ? absolute : undefined;
    }

    private _local_dir(spec: string): string | undefined {
        const existing = this._existing_dir(spec);
        if (existing !== undefined) {
            return existing;
        }
        if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("~")) {
            throw new SourceError(`no such directory: ${this._absolute(spec)}`);
        }
        return undefined;
    }
}
