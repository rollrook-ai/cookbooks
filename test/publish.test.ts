import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Publisher } from "../src/github.js";
import { Fixture } from "./fixture.js";

const TOKEN = "ghp_testtoken0123456789";
const ROOST_TOKEN = "roost-machine-token";
/** git and sh without the user's GitHub CLI, which would hand the tests the user's own token. */
const SYSTEM_PATH = "/usr/bin:/bin";

/** A GitHub API and a roost of the test's own: the signed-in user alice, her organization acme, and the
 * repositories made, each a bare repository in the sandbox. */
class FakeGitHub {
    readonly server: http.Server;
    readonly list_requests: { method: string; path: string; authorization: string | undefined; body: string }[] = [];
    readonly set_repositories = new Set<string>();
    /** The token roost hands out for github.com, undefined for none. */
    roost_github_token: string | undefined = undefined;
    private readonly _fixture: Fixture;

    constructor(fixture: Fixture) {
        this._fixture = fixture;
        this.server = http.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
            request.on("end", () => this._answer({ request, response, body }));
        });
    }

    async start(): Promise<string> {
        await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    async stop(): Promise<void> {
        await new Promise<void>((resolve) => this.server.close(() => resolve()));
    }

    bare_path(full_name: string): string {
        return path.join(this._fixture.repos, `${full_name}.git`);
    }

    private _answer(options: { request: http.IncomingMessage; response: http.ServerResponse; body: string }): void {
        const method = options.request.method ?? "GET";
        const url = new URL(options.request.url ?? "/", "http://localhost");
        const authorization = options.request.headers["authorization"];
        this.list_requests.push({ method, path: url.pathname, authorization, body: options.body });
        const send = (status: number, value: unknown): void => {
            options.response.writeHead(status, { "Content-Type": "application/json" });
            options.response.end(JSON.stringify(value));
        };
        if (url.pathname === "/v1/credentials/match") {
            if (authorization !== `Bearer ${ROOST_TOKEN}` || url.searchParams.get("repo") !== "https://github.com/") {
                send(403, { error: "forbidden" });
            } else if (this.roost_github_token === undefined) {
                send(404, { error: "no token is registered for that repository's host" });
            } else {
                send(200, { host: "github.com", username: "x-access-token", token: this.roost_github_token });
            }
            return;
        }
        if (authorization !== `Bearer ${TOKEN}`) {
            send(401, { message: "Bad credentials" });
            return;
        }
        if (method === "GET" && url.pathname === "/user") {
            send(200, { login: "alice", name: "Alice", avatar_url: "https://avatars.example/alice" });
            return;
        }
        if (method === "GET" && url.pathname === "/user/orgs") {
            send(200, [{ login: "zeta", avatar_url: "https://avatars.example/zeta" }, { login: "acme", avatar_url: "https://avatars.example/acme" }]);
            return;
        }
        const repo_match = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname);
        if (method === "GET" && repo_match !== null) {
            const full_name = `${repo_match[1]}/${repo_match[2]}`;
            if (this.set_repositories.has(full_name)) {
                send(200, this._repository(full_name, false));
            } else {
                send(404, { message: "Not Found" });
            }
            return;
        }
        const owner = url.pathname === "/user/repos" ? "alice" : /^\/orgs\/([^/]+)\/repos$/.exec(url.pathname)?.[1];
        if (method === "POST" && owner !== undefined) {
            const map_body = JSON.parse(options.body) as { name: string; private: boolean };
            const full_name = `${owner}/${map_body.name}`;
            fs.mkdirSync(this.bare_path(full_name), { recursive: true });
            this._fixture.git(this.bare_path(full_name), "init", "--quiet", "--bare");
            this.set_repositories.add(full_name);
            send(201, this._repository(full_name, map_body.private));
            return;
        }
        send(404, { message: "Not Found" });
    }

    private _repository(full_name: string, is_private: boolean): Record<string, unknown> {
        const [owner, name] = full_name.split("/");
        return {
            name,
            full_name,
            private: is_private,
            owner: { login: owner },
            html_url: `https://github.com/${full_name}`,
            clone_url: `file://${this.bare_path(full_name)}`,
        };
    }
}

let fixture: Fixture;
let github: FakeGitHub;
let api_base = "";

beforeEach(async () => {
    fixture = new Fixture();
    github = new FakeGitHub(fixture);
    api_base = await github.start();
    fixture.env["COOKBOOKS_GITHUB_API"] = api_base;
    fixture.env["PATH"] = SYSTEM_PATH;
});

afterEach(async () => {
    await github.stop();
    fixture.dispose();
});

function error_of(json: Record<string, unknown>): Record<string, unknown> {
    return json["error"] as Record<string, unknown>;
}

/** A cookbook made from the minimal template, committed and ready to publish. */
async function make_book(name: string): Promise<string> {
    const made = await fixture.run(["init", name, "--template", "minimal", "--description", "A book.", "--json"]);
    assert.equal(made.exit_code, 0, made.stderr);
    return path.join(fixture.project, name);
}

test("owners lists the signed-in user first, then their organizations", async () => {
    fixture.env["COOKBOOKS_GITHUB_TOKEN"] = TOKEN;
    const result = await fixture.run(["owners", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    assert.deepEqual(result.json["auth"], { source: "env", login: "alice" });
    assert.deepEqual(result.json["owners"], [
        { login: "alice", kind: "user", name: "Alice", avatar_url: "https://avatars.example/alice" },
        { login: "acme", kind: "org", name: null, avatar_url: "https://avatars.example/acme" },
        { login: "zeta", kind: "org", name: null, avatar_url: "https://avatars.example/zeta" },
    ]);
    assert.ok(!result.stdout.includes(TOKEN) && !result.stderr.includes(TOKEN));
});

test("publish makes the repository under an organization, points origin at it and pushes; again, it only pushes", async () => {
    fixture.env["GH_TOKEN"] = TOKEN;
    const dir = await make_book("tidy");
    const commit = fixture.git(dir, "rev-parse", "HEAD");
    const result = await fixture.run(["publish", dir, "--owner", "acme", "--private", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    assert.deepEqual(result.json["repository"], {
        owner: "acme",
        name: "tidy",
        full_name: "acme/tidy",
        html_url: "https://github.com/acme/tidy",
        clone_url: `file://${github.bare_path("acme/tidy")}`,
        private: true,
        created: true,
    });
    assert.equal(result.json["origin_set"], true);
    assert.equal(result.json["branch"], "main");
    assert.equal(result.json["commit"], commit);
    assert.equal(result.json["dirty"], false);
    const created = github.list_requests.find((request) => request.method === "POST");
    assert.equal(created?.path, "/orgs/acme/repos");
    assert.deepEqual(JSON.parse(created?.body ?? "{}"), { name: "tidy", description: "A book.", private: true, auto_init: false });
    assert.equal(fixture.git(github.bare_path("acme/tidy"), "rev-parse", "main"), commit);
    assert.equal(fixture.git(dir, "remote", "get-url", "origin"), `file://${github.bare_path("acme/tidy")}`);
    assert.equal(fixture.git(dir, "rev-parse", "--abbrev-ref", "main@{upstream}"), "origin/main");

    fixture.write_files(dir, { "main.runa": "from runa import Do, Start\n\n\ndef main() -> None:\n    Do(\"More.\")\n\n\nStart(main)\n" });
    fixture.git(dir, "commit", "--quiet", "--all", "--message", "more");
    fixture.write_files(dir, { "README.md": "changed\n" });
    const again = await fixture.run(["publish", dir, "--owner", "acme", "--json"]);
    assert.equal(again.exit_code, 0, again.stderr);
    assert.equal((again.json["repository"] as Record<string, unknown>)["created"], false);
    assert.equal(again.json["origin_set"], false);
    assert.equal(again.json["dirty"], true);
    assert.equal(fixture.git(github.bare_path("acme/tidy"), "rev-parse", "main"), fixture.git(dir, "rev-parse", "HEAD"));
    assert.equal(github.list_requests.filter((request) => request.method === "POST").length, 1);
});

test("publish defaults to the signed-in user and refuses an origin that names another repository", async () => {
    fixture.env["COOKBOOKS_GITHUB_TOKEN"] = TOKEN;
    const dir = await make_book("solo");
    fixture.git(dir, "remote", "add", "origin", "https://github.com/someone/else.git");
    const refused = await fixture.run(["publish", dir, "--json"]);
    assert.equal(error_of(refused.json)["code"], "conflict");
    const forced = await fixture.run(["publish", dir, "--force", "--json"]);
    assert.equal(forced.exit_code, 0, forced.stderr);
    assert.equal((forced.json["repository"] as Record<string, unknown>)["full_name"], "alice/solo");
    assert.equal(github.list_requests.find((request) => request.method === "POST")?.path, "/user/repos");
    assert.equal(forced.json["origin_set"], true);
});

test("publish needs a commit, and a token GitHub takes", async () => {
    fixture.env["COOKBOOKS_GITHUB_TOKEN"] = "wrong-token";
    const empty = path.join(fixture.project, "empty");
    await fixture.run(["init", empty]);
    fixture.git(empty, "init", "--quiet");
    const no_commit = await fixture.run(["publish", empty, "--json"]);
    assert.equal(error_of(no_commit.json)["code"], "usage");
    const dir = await make_book("refused");
    const refused = await fixture.run(["publish", dir, "--json"]);
    assert.equal(error_of(refused.json)["code"], "auth");
    assert.match(String(error_of(refused.json)["message"]), /refused the token from the environment/);
    assert.ok(!refused.stdout.includes("wrong-token"));
});

test("the token comes from roost when rook is connected, else from the GitHub CLI, else sign-in is asked for", async () => {
    const none = await fixture.run(["owners", "--json"]);
    assert.equal(error_of(none.json)["code"], "auth");
    assert.match(String(error_of(none.json)["message"]), /Git Credentials.*COOKBOOKS_GITHUB_TOKEN.*gh auth login/);

    const bin = path.join(fixture.root, "fake-bin");
    fixture.write_files(bin, { gh: `#!/bin/sh\n[ "$1 $2" = "auth token" ] && echo ${TOKEN}\n` });
    fs.chmodSync(path.join(bin, "gh"), 0o755);
    fixture.env["PATH"] = `${bin}:${fixture.env["PATH"] ?? ""}`;
    const from_gh = await fixture.run(["owners", "--json"]);
    assert.deepEqual(from_gh.json["auth"], { source: "gh", login: "alice" });

    fixture.write_files(path.join(fixture.home, ".config", "rook"), {
        "connect.json": JSON.stringify({ base_url: api_base, token: ROOST_TOKEN, org: "o-test" }),
    });
    const roost_without = await fixture.run(["owners", "--json"]);
    assert.deepEqual(roost_without.json["auth"], { source: "gh", login: "alice" });
    github.roost_github_token = TOKEN;
    const from_roost = await fixture.run(["owners", "--json"]);
    assert.equal(from_roost.exit_code, 0, from_roost.stderr);
    assert.deepEqual(from_roost.json["auth"], { source: "roost", login: "alice" });
    const roost_request = github.list_requests.filter((request) => request.path === "/v1/credentials/match").pop();
    assert.equal(roost_request?.authorization, `Bearer ${ROOST_TOKEN}`);
    assert.ok(!from_roost.stdout.includes(TOKEN));
});

test("git takes the token from the environment through the credential helper, never from its command line", () => {
    const output = execFileSync("git", [...Publisher.credential_options(), "credential", "fill"], {
        cwd: fixture.root,
        env: {
            ...fixture.env,
            [Publisher.ENV_GIT_USERNAME]: Publisher.GIT_USERNAME,
            [Publisher.ENV_GIT_PASSWORD]: TOKEN,
        },
        input: "protocol=https\nhost=github.com\n\n",
        encoding: "utf8",
    });
    assert.match(output, new RegExp(`username=${Publisher.GIT_USERNAME}\n`));
    assert.match(output, new RegExp(`password=${TOKEN}\n`));
    assert.ok(!Publisher.credential_options().join(" ").includes(TOKEN));
    assert.ok(Publisher.same_repository("git@github.com:Acme/Tidy.git", "https://github.com/acme/tidy"));
    assert.ok(!Publisher.same_repository("https://github.com/acme/tidy.git", "https://github.com/acme/other.git"));
});
