import fs from "node:fs";
import path from "node:path";
import { AuthError, ConflictError, GitError, GitHubError, UsageError } from "./errors.js";
import type { Git } from "./git.js";
import { Manifest } from "./manifest.js";
import { ProcessRunner, ProcessStartError } from "./process_runner.js";

/** Where a GitHub token was found. */
export type GitHubAuthSource = "env" | "roost" | "gh";

/** A GitHub token, and where it came from; the token is never printed. */
export interface GitHubAuth {
    /** The token. */
    token: string;
    /** Where it was found. */
    source: GitHubAuthSource;
}

/** Someone a repository can be made under: the signed-in user or an organization they belong to. */
export interface GitHubOwner {
    /** The user's or organization's login. */
    login: string;
    /** Which of the two it is. */
    kind: "user" | "org";
    /** The name it shows, undefined when it has none. */
    name: string | undefined;
    /** Its avatar's address. */
    avatar_url: string | undefined;
}

/** A repository on GitHub, as publishing reports it. */
export interface GitHubRepository {
    /** The login of its owner. */
    owner: string;
    /** Its name. */
    name: string;
    /** `owner/name`. */
    full_name: string;
    /** Its page. */
    html_url: string;
    /** The url it is cloned and pushed by. */
    clone_url: string;
    /** Whether only those given access see it. */
    is_private: boolean;
}

/** A cookbook published to GitHub. */
export interface PublishOutcome {
    /** The repository. */
    repository: GitHubRepository;
    /** Whether this run made it. */
    is_created: boolean;
    /** Whether origin was added or changed to point at it. */
    is_origin_set: boolean;
    /** The branch pushed. */
    branch: string;
    /** The commit pushed. */
    commit: string;
    /** Whether the work tree held changes not committed, which were not pushed. */
    is_dirty: boolean;
    /** The signed-in user. */
    login: string;
}

/** Finds the GitHub token to act with: one given in the environment, the one the user gave roost, or the GitHub CLI's. */
export class GitHubAuthFinder {
    /** The variables a token is taken from, in order: cookbooks' own, then the GitHub CLI's. */
    static readonly LIST_TOKEN_ENV = ["COOKBOOKS_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];
    /** The repository roost is asked the token of, which names only the host. */
    static readonly ROOST_MATCH_REPO = "https://github.com/";
    private static readonly _ROOST_CONNECT_FILE = path.join("rook", "connect.json");
    private static readonly _ROOST_TIMEOUT_MS = 10_000;
    private static readonly _GH_COMMAND = "gh";
    private static readonly _GH_HOST = "github.com";

    private readonly _env: NodeJS.ProcessEnv;
    private readonly _home: string;

    /** @param options - the environment and the home directory rook's connection is read under */
    constructor(options: { env: NodeJS.ProcessEnv; home: string }) {
        this._env = options.env;
        this._home = options.home;
    }

    /**
     * Find a token.
     *
     * @returns the first token found
     * @throws AuthError when none is found, saying how to sign in
     */
    async find(): Promise<GitHubAuth> {
        for (const name of GitHubAuthFinder.LIST_TOKEN_ENV) {
            const value = this._env[name]?.trim();
            if (value !== undefined && value !== "") {
                return { token: value, source: "env" };
            }
        }
        const from_roost = await this._from_roost();
        if (from_roost !== undefined) {
            return { token: from_roost, source: "roost" };
        }
        const from_gh = await this._from_gh();
        if (from_gh !== undefined) {
            return { token: from_gh, source: "gh" };
        }
        throw new AuthError(
            "no GitHub sign-in found: add a github.com token in RollRook (Settings, Roost, Git Credentials), "
            + "set COOKBOOKS_GITHUB_TOKEN, or run gh auth login",
        );
    }

    /** The token registered for github.com on the roost rook is connected to, if roost hands it to this machine. */
    private async _from_roost(): Promise<string | undefined> {
        const config_home = this._env["XDG_CONFIG_HOME"] || path.join(this._home, ".config");
        const file = path.join(config_home, GitHubAuthFinder._ROOST_CONNECT_FILE);
        if (!fs.existsSync(file)) {
            return undefined;
        }
        let map_connect: Record<string, unknown> = {};
        try {
            map_connect = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                return undefined;
            }
            throw err;
        }
        const base_url = map_connect["base_url"];
        const roost_token = map_connect["token"];
        const org = map_connect["org"];
        if (typeof base_url !== "string" || typeof roost_token !== "string" || base_url === "" || roost_token === "") {
            return undefined;
        }
        const map_headers: Record<string, string> = { Authorization: `Bearer ${roost_token}` };
        if (typeof org === "string" && org !== "") {
            map_headers["X-Roost-Org"] = org;
        }
        const url = `${base_url.replace(/\/+$/, "")}/v1/credentials/match?repo=${encodeURIComponent(GitHubAuthFinder.ROOST_MATCH_REPO)}`;
        try {
            const response = await fetch(url, {
                headers: map_headers,
                signal: AbortSignal.timeout(GitHubAuthFinder._ROOST_TIMEOUT_MS),
            });
            if (!response.ok) {
                return undefined;
            }
            const map_credential = await response.json() as Record<string, unknown>;
            const token = map_credential["token"];
            return typeof token === "string" && token !== "" ? token : undefined;
        } catch (err: unknown) {
            if (err instanceof TypeError || err instanceof SyntaxError || (err instanceof Error && err.name === "TimeoutError")) {
                return undefined;
            }
            throw err;
        }
    }

    /** The GitHub CLI's token, when it is installed and signed in. */
    private async _from_gh(): Promise<string | undefined> {
        try {
            const result = await ProcessRunner.run({
                command: GitHubAuthFinder._GH_COMMAND,
                list_args: ["auth", "token", "--hostname", GitHubAuthFinder._GH_HOST],
                cwd: this._home,
                env: this._env,
            });
            const token = result.stdout.trim();
            return result.exit_code === 0 && token !== "" ? token : undefined;
        } catch (err: unknown) {
            if (err instanceof ProcessStartError) {
                return undefined;
            }
            throw err;
        }
    }
}

/** The part of GitHub's REST API publishing needs. */
export class GitHubClient {
    /** The API `COOKBOOKS_GITHUB_API` replaces, for tests and GitHub Enterprise. */
    static readonly API_BASE_DEFAULT = "https://api.github.com";
    private static readonly _API_VERSION = "2022-11-28";
    private static readonly _USER_AGENT = "cookbooks-cli";
    private static readonly _STATUS_UNAUTHORIZED = 401;
    private static readonly _STATUS_FORBIDDEN = 403;
    private static readonly _STATUS_NOT_FOUND = 404;
    private static readonly _ORGS_PER_PAGE = 100;
    private static readonly _TIMEOUT_MS = 30_000;

    private readonly _auth: GitHubAuth;
    private readonly _api_base: string;

    /** @param options - the token to act with and the API's base url */
    constructor(options: { auth: GitHubAuth; api_base: string | undefined }) {
        this._auth = options.auth;
        this._api_base = (options.api_base || GitHubClient.API_BASE_DEFAULT).replace(/\/+$/, "");
    }

    /**
     * The signed-in user.
     *
     * @returns the user as an owner
     */
    async viewer(): Promise<GitHubOwner> {
        const map_user = await this._request({ method: "GET", path: "/user" });
        return GitHubClient._owner({ map_value: map_user, kind: "user" });
    }

    /**
     * The owners a repository can be made under: the user first, then their organizations by login.
     *
     * @returns the owners
     */
    async owners(): Promise<GitHubOwner[]> {
        const viewer = await this.viewer();
        let list_orgs: GitHubOwner[] = [];
        try {
            const list_values = await this._request({ method: "GET", path: `/user/orgs?per_page=${GitHubClient._ORGS_PER_PAGE}` });
            if (Array.isArray(list_values)) {
                list_orgs = list_values.map((map_value) => GitHubClient._owner({ map_value, kind: "org" }));
            }
        } catch (err: unknown) {
            if (!(err instanceof GitHubError && err.status === GitHubClient._STATUS_FORBIDDEN)) {
                throw err;
            }
        }
        list_orgs.sort((a, b) => a.login.localeCompare(b.login));
        return [viewer, ...list_orgs];
    }

    /**
     * A repository, if it exists and the token sees it.
     *
     * @param options - its owner and name
     * @returns the repository, undefined when GitHub answers 404
     */
    async repository(options: { owner: string; name: string }): Promise<GitHubRepository | undefined> {
        try {
            const map_repository = await this._request({
                method: "GET",
                path: `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.name)}`,
            });
            return GitHubClient._repository(map_repository);
        } catch (err: unknown) {
            if (err instanceof GitHubError && err.status === GitHubClient._STATUS_NOT_FOUND) {
                return undefined;
            }
            throw err;
        }
    }

    /**
     * Make an empty repository.
     *
     * @param options - its owner, whether that is the signed-in user, its name, description and visibility
     * @returns the repository made
     */
    async create_repository(options: {
        owner: string;
        is_viewer: boolean;
        name: string;
        description: string;
        is_private: boolean;
    }): Promise<GitHubRepository> {
        const map_repository = await this._request({
            method: "POST",
            path: options.is_viewer ? "/user/repos" : `/orgs/${encodeURIComponent(options.owner)}/repos`,
            map_body: {
                name: options.name,
                description: options.description,
                private: options.is_private,
                auto_init: false,
            },
        });
        return GitHubClient._repository(map_repository);
    }

    private async _request(options: {
        method: string;
        path: string;
        map_body?: Record<string, unknown>;
    }): Promise<unknown> {
        let response: Response | undefined = undefined;
        try {
            response = await fetch(`${this._api_base}${options.path}`, {
                method: options.method,
                headers: {
                    "Accept": "application/vnd.github+json",
                    "Authorization": `Bearer ${this._auth.token}`,
                    "User-Agent": GitHubClient._USER_AGENT,
                    "X-GitHub-Api-Version": GitHubClient._API_VERSION,
                    ...(options.map_body === undefined ? {} : { "Content-Type": "application/json" }),
                },
                body: options.map_body === undefined ? undefined : JSON.stringify(options.map_body),
                signal: AbortSignal.timeout(GitHubClient._TIMEOUT_MS),
            });
        } catch (err: unknown) {
            if (err instanceof TypeError || (err instanceof Error && err.name === "TimeoutError")) {
                throw new GitHubError(`cannot reach GitHub at ${this._api_base}: ${err.message}`, { status: undefined, cause: err });
            }
            throw err;
        }
        const text = await response.text();
        let value: unknown = undefined;
        try {
            value = text === "" ? undefined : JSON.parse(text);
        } catch (err: unknown) {
            if (!(err instanceof SyntaxError)) {
                throw err;
            }
        }
        if (response.status === GitHubClient._STATUS_UNAUTHORIZED) {
            throw new AuthError(
                `GitHub refused the token from ${GitHubClient.source_text(this._auth.source)}; sign in again`,
            );
        }
        if (!response.ok) {
            const message = typeof value === "object" && value !== null && "message" in value
                ? String((value as { message: unknown }).message)
                : text.slice(0, 200);
            throw new GitHubError(
                `GitHub answered ${response.status} to ${options.method} ${options.path.split("?")[0]}: ${message}`,
                { status: response.status },
            );
        }
        return value;
    }

    /**
     * How a token's source reads in a sentence.
     *
     * @param source - where the token came from
     * @returns the words for it
     */
    static source_text(source: GitHubAuthSource): string {
        switch (source) {
            case "env":
                return "the environment";
            case "roost":
                return "roost";
            case "gh":
                return "the GitHub CLI";
        }
    }

    private static _owner(options: { map_value: unknown; kind: "user" | "org" }): GitHubOwner {
        const map_value = GitHubClient._object(options.map_value);
        const login = map_value["login"];
        if (typeof login !== "string") {
            throw new GitHubError("GitHub answered an account without a login", { status: undefined });
        }
        const name = map_value["name"];
        const avatar_url = map_value["avatar_url"];
        return {
            login,
            kind: options.kind,
            name: typeof name === "string" && name !== "" ? name : undefined,
            avatar_url: typeof avatar_url === "string" ? avatar_url : undefined,
        };
    }

    private static _repository(value: unknown): GitHubRepository {
        const map_value = GitHubClient._object(value);
        const map_owner = GitHubClient._object(map_value["owner"]);
        const list_fields = [map_owner["login"], map_value["name"], map_value["full_name"], map_value["html_url"], map_value["clone_url"]];
        if (!list_fields.every((field) => typeof field === "string")) {
            throw new GitHubError("GitHub answered a repository without its names and urls", { status: undefined });
        }
        return {
            owner: String(map_owner["login"]),
            name: String(map_value["name"]),
            full_name: String(map_value["full_name"]),
            html_url: String(map_value["html_url"]),
            clone_url: String(map_value["clone_url"]),
            is_private: map_value["private"] === true,
        };
    }

    private static _object(value: unknown): Record<string, unknown> {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
            throw new GitHubError("GitHub answered something other than an object", { status: undefined });
        }
        return value as Record<string, unknown>;
    }
}

/** Publishes a cookbook's repository to GitHub: makes the repository when it is missing, points origin at it
 * and pushes the branch checked out. */
export class Publisher {
    /** The variables git's credential helper reads the user name and token from, so neither is on a command line. */
    static readonly ENV_GIT_USERNAME = "COOKBOOKS_GIT_USERNAME";
    static readonly ENV_GIT_PASSWORD = "COOKBOOKS_GIT_PASSWORD";
    /** The user name GitHub takes with a token over https. */
    static readonly GIT_USERNAME = "x-access-token";
    private static readonly _REMOTE = "origin";
    private static readonly _REDACTED = "***";

    private readonly _git: Git;
    private readonly _client: GitHubClient;
    private readonly _auth: GitHubAuth;

    /** @param options - the git client, the GitHub client and the token it acts with */
    constructor(options: { git: Git; client: GitHubClient; auth: GitHubAuth }) {
        this._git = options.git;
        this._client = options.client;
        this._auth = options.auth;
    }

    /**
     * What git is told on its command line to take its credential from the environment, in place of any
     * helper it is set up with.
     *
     * @returns the options to put before git's command
     */
    static credential_options(): string[] {
        return [
            "-c",
            "credential.helper=",
            "-c",
            `credential.helper=!f() { echo username=$${Publisher.ENV_GIT_USERNAME}; echo password=$${Publisher.ENV_GIT_PASSWORD}; }; f`,
        ];
    }

    /**
     * Publish a cookbook.
     *
     * @param options - the cookbook's root; the owner, the signed-in user when undefined; the repository's
     *     name, the cookbook's when undefined; whether a repository made is private; and whether to point an
     *     origin that names another repository at this one
     * @returns what was done
     * @throws UsageError when the cookbook is not a repository with a commit on a branch
     * @throws ConflictError when origin names another repository and `is_forced` is false
     */
    async publish(options: {
        dir: string;
        owner: string | undefined;
        name: string | undefined;
        is_private: boolean;
        is_forced: boolean;
    }): Promise<PublishOutcome> {
        const manifest = Manifest.read(options.dir);
        if (!await this._git.is_work_tree(options.dir)) {
            throw new UsageError(`${options.dir} is not a git repository; run git init and commit first`);
        }
        let commit = "";
        let branch = "";
        try {
            commit = await this._git.head_commit(options.dir);
            branch = await this._git.run({ cwd: options.dir, list_args: ["symbolic-ref", "--quiet", "--short", "HEAD"] });
        } catch (err: unknown) {
            if (err instanceof GitError) {
                throw new UsageError(`${options.dir} needs a commit on a branch to publish`);
            }
            throw err;
        }
        const viewer = await this._client.viewer();
        const owner = options.owner ?? viewer.login;
        const name = options.name ?? manifest.name;
        const existing = await this._client.repository({ owner, name });
        const repository = existing ?? await this._client.create_repository({
            owner,
            is_viewer: owner.toLowerCase() === viewer.login.toLowerCase(),
            name,
            description: manifest.description,
            is_private: options.is_private,
        });
        const is_origin_set = await this._point_origin({ dir: options.dir, repository, is_forced: options.is_forced });
        await this._push({ dir: options.dir, branch });
        const list_changed = await this._git.changed_files(options.dir);
        return {
            repository,
            is_created: existing === undefined,
            is_origin_set,
            branch,
            commit,
            is_dirty: list_changed.length > 0,
            login: viewer.login,
        };
    }

    /** Point origin at the repository, unless it already names it. */
    private async _point_origin(options: { dir: string; repository: GitHubRepository; is_forced: boolean }): Promise<boolean> {
        let current: string | undefined = undefined;
        try {
            current = await this._git.run({ cwd: options.dir, list_args: ["remote", "get-url", Publisher._REMOTE] });
        } catch (err: unknown) {
            if (!(err instanceof GitError)) {
                throw err;
            }
        }
        if (current !== undefined && Publisher.same_repository(current, options.repository.clone_url)) {
            return false;
        }
        if (current !== undefined && !options.is_forced) {
            throw new ConflictError(
                `origin of ${options.dir} is ${current}, not ${options.repository.clone_url}; pass --force to point it there`,
            );
        }
        await this._git.run({
            cwd: options.dir,
            list_args: current === undefined
                ? ["remote", "add", Publisher._REMOTE, options.repository.clone_url]
                : ["remote", "set-url", Publisher._REMOTE, options.repository.clone_url],
        });
        return true;
    }

    private async _push(options: { dir: string; branch: string }): Promise<void> {
        try {
            await this._git.run({
                cwd: options.dir,
                list_args: [...Publisher.credential_options(), "push", "--quiet", "--set-upstream", Publisher._REMOTE, options.branch],
                map_env: {
                    [Publisher.ENV_GIT_USERNAME]: Publisher.GIT_USERNAME,
                    [Publisher.ENV_GIT_PASSWORD]: this._auth.token,
                },
            });
        } catch (err: unknown) {
            if (err instanceof GitError) {
                throw new GitError(err.message.split(this._auth.token).join(Publisher._REDACTED));
            }
            throw err;
        }
    }

    /**
     * Whether two remote urls name the same GitHub repository, over https or ssh, with `.git` or without.
     *
     * @param first - one url
     * @param second - the other
     * @returns true when they name the same host, owner and repository
     */
    static same_repository(first: string, second: string): boolean {
        return Publisher._repository_key(first) === Publisher._repository_key(second);
    }

    private static _repository_key(url: string): string {
        const without_scheme = url.trim()
            .replace(/^[a-z+]+:\/\//i, "")
            .replace(/^[^@/]+@/, "")
            .replace(/\.git$/, "")
            .replace(/\/+$/, "");
        return without_scheme.replace(":", "/").toLowerCase();
    }
}
