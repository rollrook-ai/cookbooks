import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { RunaCcCliChecker } from "../src/checker.js";
import { Fixture, MAIN_RUNA, manifest_text, skill_text } from "./fixture.js";

let fixture: Fixture;

beforeEach(() => {
    fixture = new Fixture();
});

afterEach(() => {
    fixture.dispose();
});

test("add from a local path installs into .cookbooks, records the lock and installs its skills", async () => {
    const source = path.join(fixture.work, "local-book");
    fixture.checker.reference("local-book", "skills/notes");
    fixture.write_files(source, {
        "cookbook.toml": manifest_text({ name: "local-book" }),
        "main.runa": MAIN_RUNA,
        "skills/notes/SKILL.md": skill_text("note-taker"),
    });
    const result = await fixture.run(["add", source, "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    const installed = path.join(fixture.project, ".cookbooks", "local-book");
    assert.ok(fs.existsSync(path.join(installed, "cookbook.toml")));
    assert.deepEqual(fixture.skills_runner.list_calls, [{
        action: "add",
        folder: path.join(installed, "skills", "notes"),
        list_names: [],
        is_global: false,
        cwd: fixture.project,
    }]);
    const lock = fixture.read_lock(fixture.project_lock);
    assert.equal(lock.version, 1);
    const entry = lock.cookbooks["local-book"];
    assert.ok(entry !== undefined);
    assert.equal(entry["source_type"], "local");
    assert.equal(entry["install"], "copy");
    assert.equal(entry["url"], source);
    assert.equal(entry["commit"], null);
    assert.equal(entry["path"], installed);
    assert.equal(entry["direct"], true);
    assert.deepEqual(entry["skills"], [{ name: "note-taker", installed_name: "note-taker", folder: "skills/notes", commit: null, tree: null }]);
    const cookbook = result.json["cookbook"] as Record<string, unknown>;
    assert.equal(result.json["ok"], true);
    assert.equal(result.json["command"], "add");
    assert.equal(cookbook["status"], "installed");
    assert.deepEqual(result.json["skills_installed"], ["note-taker"]);
});

test("add from a git url at a tag checks out that tag, with its submodules", async () => {
    const repos = fixture.make_cookbook_with_submodule({ name: "tagged" });
    const tagged_commit = fixture.tag_and_push({ work: repos.cookbook_work, tag: "v0.1.0" });
    fixture.commit_and_push({ work: repos.cookbook_work, map_files: { "main.runa": `${MAIN_RUNA}\n` } });
    const result = await fixture.run(["add", `${repos.cookbook_url}@v0.1.0`, "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    const cookbook = result.json["cookbook"] as Record<string, unknown>;
    assert.equal(cookbook["commit"], tagged_commit);
    assert.equal(cookbook["ref"], "v0.1.0");
    assert.equal(cookbook["source_type"], "git");
    assert.equal(cookbook["install"], "repository");
    const installed = path.join(fixture.project, ".cookbooks", "tagged");
    assert.ok(fs.existsSync(path.join(installed, "skills/toolkit/skills/probe/SKILL.md")));
    assert.equal(fixture.git(installed, "rev-parse", "HEAD"), tagged_commit);
    assert.equal(fixture.git(installed, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(fixture.git(installed, "status", "--porcelain"), "");
    assert.equal(fixture.git(path.join(installed, "skills/toolkit"), "rev-parse", "--is-shallow-repository"), "false");
    assert.deepEqual(fs.readdirSync(path.join(fixture.project, ".cookbooks")), ["tagged"]);
    assert.deepEqual(fixture.skills_runner.list_added_folders, [path.join(installed, "skills/toolkit/skills/probe")]);
    const list_skills = cookbook["skills"] as Record<string, unknown>[];
    assert.equal(list_skills[0]?.["commit"], fixture.git(repos.skill_work, "rev-parse", "HEAD"));
});

test("add owner/repo/subpath installs the cookbook in that folder", async () => {
    fixture.make_repo({
        owner: "acme",
        name: "monorepo",
        map_files: {
            "cookbooks/alpha/cookbook.toml": manifest_text({ name: "alpha" }),
            "cookbooks/alpha/main.runa": MAIN_RUNA,
            "README.md": "root\n",
        },
    });
    const result = await fixture.run(["add", "acme/monorepo/cookbooks/alpha", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    const cookbook = result.json["cookbook"] as Record<string, unknown>;
    assert.equal(cookbook["source_type"], "github");
    assert.equal(cookbook["subpath"], "cookbooks/alpha");
    assert.equal(cookbook["source"], "acme/monorepo/cookbooks/alpha");
    const installed = path.join(fixture.project, ".cookbooks", "alpha");
    assert.equal(cookbook["install"], "copy");
    assert.ok(fs.existsSync(path.join(installed, "main.runa")));
    assert.ok(!fs.existsSync(path.join(installed, "README.md")));
    assert.ok(!fs.existsSync(path.join(installed, ".git")));
});

test("add installs git and path dependencies beside the cookbook, recursively", async () => {
    fixture.checker.reference("base", "skills/shared");
    const base = fixture.make_repo({
        name: "base",
        map_files: {
            "cookbook.toml": manifest_text({ name: "base" }),
            "main.runa": MAIN_RUNA,
            "skills/shared/SKILL.md": skill_text("shared"),
        },
    });
    fixture.tag_and_push({ work: base.work, tag: "v1" });
    fixture.make_repo({
        owner: "acme",
        name: "suite",
        map_files: {
            "top/cookbook.toml": manifest_text({
                name: "top",
                dependencies: [
                    "helper = { path = \"../helper\" }",
                    `base = { git = "${base.url}", ref = "v1" }`,
                ],
            }),
            "top/main.runa": MAIN_RUNA,
            "helper/cookbook.toml": manifest_text({
                name: "helper",
                dependencies: [`base = { git = "${base.url}", ref = "v1" }`],
            }),
            "helper/main.runa": MAIN_RUNA,
        },
    });
    const result = await fixture.run(["add", "acme/suite/top", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    const list_dependencies = result.json["dependencies"] as Record<string, unknown>[];
    assert.deepEqual(list_dependencies.map((dependency) => [dependency["name"], dependency["status"]]), [
        ["helper", "installed"],
        ["base", "installed"],
    ]);
    for (const name of ["top", "helper", "base"]) {
        assert.ok(fs.existsSync(path.join(fixture.project, ".cookbooks", name, "cookbook.toml")), name);
    }
    const lock = fixture.read_lock(fixture.project_lock);
    assert.equal(lock.cookbooks["helper"]?.["subpath"], "helper");
    assert.equal(lock.cookbooks["top"]?.["install"], "copy");
    assert.equal(lock.cookbooks["helper"]?.["install"], "copy");
    assert.equal(lock.cookbooks["base"]?.["install"], "repository");
    assert.ok(fs.existsSync(path.join(fixture.project, ".cookbooks", "base", ".git")));
    assert.ok(!fs.existsSync(path.join(fixture.project, ".cookbooks", "helper", ".git")));
    assert.equal(lock.cookbooks["helper"]?.["direct"], false);
    assert.deepEqual(lock.cookbooks["base"]?.["required_by"], ["helper", "top"]);
    assert.deepEqual(fixture.skills_runner.list_added_folders, [path.join(fixture.project, ".cookbooks/base/skills/shared")]);
});

test("a dependency named unlike its cookbook is refused", async () => {
    const other = fixture.make_repo({
        name: "other",
        map_files: { "cookbook.toml": manifest_text({ name: "other" }), "main.runa": MAIN_RUNA },
    });
    const source = path.join(fixture.work, "wants");
    fixture.write_files(source, {
        "cookbook.toml": manifest_text({ name: "wants", dependencies: [`expected = { git = "${other.url}" }`] }),
        "main.runa": MAIN_RUNA,
    });
    const result = await fixture.run(["add", source, "--json"]);
    assert.equal(result.exit_code, 1);
    assert.equal(result.json["ok"], false);
    assert.equal((result.json["error"] as Record<string, unknown>)["code"], "manifest");
});

test("add -g installs into ~/.cookbooks with a global lock and global skills", async () => {
    const source = path.join(fixture.work, "global-book");
    fixture.checker.reference("global-book", "skills/g");
    fixture.write_files(source, {
        "cookbook.toml": manifest_text({ name: "global-book" }),
        "main.runa": MAIN_RUNA,
        "skills/g/SKILL.md": skill_text("g"),
    });
    const result = await fixture.run(["add", source, "-g"]);
    assert.equal(result.exit_code, 0, result.stderr);
    assert.ok(result.stdout.includes("Done: global-book 0.1.0"));
    assert.ok(fs.existsSync(path.join(fixture.home, ".cookbooks", "global-book", "cookbook.toml")));
    assert.equal(fixture.read_lock(fixture.global_lock).cookbooks["global-book"]?.["scope"], "global");
    assert.ok(!fs.existsSync(fixture.project_lock));
    assert.equal(fixture.skills_runner.list_calls[0]?.is_global, true);
    assert.equal(fixture.skills_runner.list_calls[0]?.cwd, fixture.home);
});

test("list shows both scopes, and --json gives every lock field", async () => {
    for (const [name, list_flags] of [["one", []], ["two", ["-g"]]] as const) {
        const source = path.join(fixture.work, name);
        fixture.write_files(source, { "cookbook.toml": manifest_text({ name }), "main.runa": MAIN_RUNA });
        assert.equal((await fixture.run(["add", source, ...list_flags])).exit_code, 0);
    }
    const human = await fixture.run(["ls"]);
    assert.match(human.stdout, /Project cookbooks\n {2}one 0\.1\.0/);
    assert.match(human.stdout, /Global cookbooks\n {2}two 0\.1\.0/);
    const all = await fixture.run(["list", "--json"]);
    const list_cookbooks = all.json["cookbooks"] as Record<string, unknown>[];
    assert.deepEqual(list_cookbooks.map((cookbook) => [cookbook["name"], cookbook["scope"]]), [["one", "project"], ["two", "global"]]);
    assert.deepEqual(Object.keys(list_cookbooks[0] ?? {}).sort(), [
        "commit", "description", "direct", "dirty", "install", "installed_at", "name", "path", "ref", "required_by", "scope",
        "skills", "source", "source_type", "subpath", "updated_at", "url", "version",
    ]);
    const global_only = await fixture.run(["ls", "-g", "--json"]);
    assert.equal((global_only.json["cookbooks"] as unknown[]).length, 1);
    const empty = new Fixture();
    try {
        assert.match((await empty.run(["ls"])).stdout, /No cookbooks installed/);
    } finally {
        empty.dispose();
    }
});

test("remove deletes the cookbook, the dependencies only it needed and the skills only they brought", async () => {
    const shared_source = path.join(fixture.work, "shared");
    fixture.checker.reference("shared", "skills/common");
    fixture.write_files(shared_source, {
        "cookbook.toml": manifest_text({ name: "shared" }),
        "main.runa": MAIN_RUNA,
        "skills/common/SKILL.md": skill_text("common"),
    });
    for (const name of ["first", "second"]) {
        fixture.checker.reference(name, "skills/own", "skills/common");
        fixture.write_files(path.join(fixture.work, name), {
            "cookbook.toml": manifest_text({
                name,
                dependencies: ["shared = { path = \"../shared\" }"],
            }),
            "main.runa": MAIN_RUNA,
            "skills/own/SKILL.md": skill_text(`${name}-own`),
            "skills/common/SKILL.md": skill_text("common"),
        });
        assert.equal((await fixture.run(["add", path.join(fixture.work, name)])).exit_code, 0);
    }
    fixture.skills_runner.clear();
    const refused = await fixture.run(["remove", "shared", "--json"]);
    assert.equal(refused.exit_code, 1);
    assert.equal((refused.json["error"] as Record<string, unknown>)["code"], "conflict");

    const first = await fixture.run(["rm", "first", "--json"]);
    assert.equal(first.exit_code, 0, first.stderr);
    assert.deepEqual(first.json["removed"], [{ name: "first", scope: "project", path: path.join(fixture.project, ".cookbooks", "first") }]);
    assert.deepEqual(first.json["skills_removed"], ["first-own"]);
    assert.ok(!fs.existsSync(path.join(fixture.project, ".cookbooks", "first")));
    assert.deepEqual(fixture.read_lock(fixture.project_lock).cookbooks["shared"]?.["required_by"], ["second"]);

    const second = await fixture.run(["rm", "second", "--json"]);
    assert.deepEqual((second.json["removed"] as Record<string, unknown>[]).map((removed) => removed["name"]), ["second", "shared"]);
    assert.deepEqual((second.json["skills_removed"] as string[]).sort(), ["common", "second-own"]);
    assert.deepEqual(fixture.read_lock(fixture.project_lock).cookbooks, {});
    assert.ok(!fs.existsSync(path.join(fixture.project, ".cookbooks", "shared")));

    const missing = await fixture.run(["rm", "nothing"]);
    assert.equal(missing.exit_code, 1);
    assert.match(missing.stderr, /nothing is not installed/);
});

test("remove --force removes a cookbook others depend on", async () => {
    fixture.write_files(path.join(fixture.work, "dep"), { "cookbook.toml": manifest_text({ name: "dep" }), "main.runa": MAIN_RUNA });
    fixture.write_files(path.join(fixture.work, "app"), {
        "cookbook.toml": manifest_text({ name: "app", dependencies: ["dep = { path = \"../dep\" }"] }),
        "main.runa": MAIN_RUNA,
    });
    await fixture.run(["add", path.join(fixture.work, "app")]);
    const result = await fixture.run(["rm", "dep", "--force", "--json"]);
    assert.equal(result.exit_code, 0);
    assert.deepEqual(Object.keys(fixture.read_lock(fixture.project_lock).cookbooks), ["app"]);
});

test("update moves to the newest commit and reinstalls only skills whose submodule changed", async () => {
    const repos = fixture.make_cookbook_with_submodule({ name: "moving" });
    assert.equal((await fixture.run(["add", repos.cookbook_url])).exit_code, 0);
    fixture.skills_runner.clear();

    const unchanged = await fixture.run(["update", "--json"]);
    assert.deepEqual((unchanged.json["updates"] as Record<string, unknown>[]).map((update) => update["status"]), ["unchanged"]);

    const changed_main = fixture.commit_and_push({ work: repos.cookbook_work, map_files: { "main.runa": `${MAIN_RUNA}\n` } });
    const first = await fixture.run(["update", "moving", "--json"]);
    assert.equal(first.exit_code, 0, first.stderr);
    const first_update = (first.json["updates"] as Record<string, unknown>[])[0] ?? {};
    assert.equal(first_update["status"], "updated");
    assert.equal(first_update["to"], changed_main);
    assert.deepEqual(first_update["skills_installed"], []);
    assert.deepEqual(fixture.skills_runner.list_calls, []);

    fixture.commit_and_push({ work: repos.skill_work, map_files: { "skills/probe/SKILL.md": `${skill_text("probe")}\nMore.\n` } });
    fixture.git(path.join(repos.cookbook_work, "skills/toolkit"), "pull", "--quiet", "origin", "main");
    fixture.git(repos.cookbook_work, "add", "skills/toolkit");
    fixture.git(repos.cookbook_work, "commit", "--quiet", "-m", "bump toolkit");
    fixture.git(repos.cookbook_work, "push", "--quiet", "origin", "HEAD:main");
    const second = await fixture.run(["update", "--json"]);
    const second_update = (second.json["updates"] as Record<string, unknown>[])[0] ?? {};
    assert.equal(second_update["status"], "updated");
    assert.deepEqual(second_update["skills_installed"], ["probe"]);
    assert.ok(fs.readFileSync(path.join(fixture.project, ".cookbooks/moving/skills/toolkit/skills/probe/SKILL.md"), "utf8").includes("More."));
});

test("update name@ref moves to another ref and records it", async () => {
    const repo = fixture.make_repo({
        name: "pinned",
        map_files: { "cookbook.toml": manifest_text({ name: "pinned" }), "main.runa": MAIN_RUNA },
    });
    const first = fixture.tag_and_push({ work: repo.work, tag: "v1" });
    fixture.commit_and_push({ work: repo.work, map_files: { "cookbook.toml": manifest_text({ name: "pinned", version: "0.2.0" }) } });
    const second = fixture.tag_and_push({ work: repo.work, tag: "v2" });
    await fixture.run(["add", `${repo.url}@v1`]);
    assert.equal(fixture.read_lock(fixture.project_lock).cookbooks["pinned"]?.["commit"], first);
    const result = await fixture.run(["update", "pinned@v2", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    const entry = fixture.read_lock(fixture.project_lock).cookbooks["pinned"] ?? {};
    assert.equal(entry["commit"], second);
    assert.equal(entry["ref"], "v2");
    assert.equal(entry["version"], "0.2.0");
    const missing = await fixture.run(["update", "absent", "--json"]);
    assert.equal((missing.json["error"] as Record<string, unknown>)["code"], "not_found");
});

test("info shows one cookbook", async () => {
    const source = path.join(fixture.work, "described");
    fixture.checker.reference("described", "skills/s");
    fixture.write_files(source, {
        "cookbook.toml": manifest_text({ name: "described" }),
        "main.runa": MAIN_RUNA,
        "skills/s/SKILL.md": skill_text("s"),
    });
    await fixture.run(["add", source]);
    const human = await fixture.run(["info", "described"]);
    assert.match(human.stdout, /described 0\.1\.0\n {2}The described cookbook\./);
    assert.match(human.stdout, /Entry: +main\.runa/);
    const json = await fixture.run(["info", "described", "--json"]);
    const cookbook = json.json["cookbook"] as Record<string, unknown>;
    assert.equal(cookbook["entry"], "main.runa");
    assert.equal(cookbook["is_present"], true);
    assert.deepEqual(cookbook["dependencies"], []);
});

test("errors under --json are a JSON object with a code", async () => {
    const result = await fixture.run(["add", "--json"]);
    assert.equal(result.exit_code, 1);
    assert.deepEqual(result.json, { ok: false, command: "add", error: { code: "usage", message: "usage: cookbooks add <source>" } });
    const unknown = await fixture.run(["frobnicate"]);
    assert.match(unknown.stderr, /unknown command: frobnicate/);
    const help = await fixture.run(["--help"]);
    assert.match(help.stdout, /^Usage: cookbooks <command> \[options\]/);
});

/** A directory holding one executable runa-cc script with the given body. */
function fake_runa_cc(body: string): string {
    const dir = path.join(fixture.root, "fake-bin");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "runa-cc");
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(file, 0o755);
    return dir;
}

test("add installs the skill folders runa-cc's outline lists for the cookbook", async () => {
    const source = path.join(fixture.work, "outlined");
    fixture.write_files(source, {
        "cookbook.toml": manifest_text({ name: "outlined" }),
        "main.runa": MAIN_RUNA,
        "skills/design/SKILL.md": skill_text("frontend-design"),
        "skills/unused/SKILL.md": skill_text("unused"),
    });
    const outline = JSON.stringify({
        format: "runa-cc-outline",
        version: 4,
        ok: true,
        diagnostics: [],
        files: {},
        skills: [{ path: "skills/design", name: "frontend-design" }, { path: "skills/design", name: "frontend-design" }],
    });
    const bin = fake_runa_cc(`[ "$1" = outline ] || exit 2\necho '${outline}'`);
    const result = await fixture.run(["add", source, "--json"], { checker: new RunaCcCliChecker({ PATH: bin }) });
    assert.equal(result.exit_code, 0, result.stderr);
    const installed = path.join(fixture.project, ".cookbooks", "outlined");
    assert.deepEqual(fixture.skills_runner.list_added_folders, [path.join(installed, "skills/design")]);
    assert.deepEqual(fixture.read_lock(fixture.project_lock).cookbooks["outlined"]?.["skills"], [
        { name: "frontend-design", installed_name: "frontend-design", folder: "skills/design", commit: null, tree: null },
    ]);
});

test("a skill folder runa-cc lists without a SKILL.md refuses the install", async () => {
    const source = path.join(fixture.work, "hollow");
    fixture.write_files(source, { "cookbook.toml": manifest_text({ name: "hollow" }), "main.runa": MAIN_RUNA });
    fixture.checker.reference("hollow", "skills/toolkit/skills/probe");
    const result = await fixture.run(["add", source, "--json"]);
    assert.equal(result.exit_code, 1);
    assert.match(
        String((result.json["error"] as Record<string, unknown>)["message"]),
        /no SKILL\.md in skills\/toolkit\/skills\/probe \(is its submodule checked out\?\)/,
    );
});

test("without runa-cc a cookbook installs with no skills and a warning; update installs them once it is there", async () => {
    const source = path.join(fixture.work, "blind");
    fixture.write_files(source, {
        "cookbook.toml": manifest_text({ name: "blind" }),
        "main.runa": MAIN_RUNA,
        "skills/s/SKILL.md": skill_text("blind-s"),
    });
    fixture.checker.reference("blind", "skills/s");
    const missing = new RunaCcCliChecker({ PATH: path.join(fixture.root, "empty-bin") });
    const result = await fixture.run(["add", source, "--json"], { checker: missing });
    assert.equal(result.exit_code, 0, result.stderr);
    assert.match(result.stderr, /warning: blind's skills were not installed: runa-cc is not on PATH; run cookbooks update blind once runa-cc can read them/);
    assert.deepEqual(fixture.skills_runner.list_calls, []);
    assert.deepEqual(fixture.read_lock(fixture.project_lock).cookbooks["blind"]?.["skills"], []);

    const old = fake_runa_cc("echo '{\"format\":\"runa-cc-outline\",\"version\":2,\"skills\":[{\"path\":\"skills/s\",\"name\":\"blind-s\"}]}'");
    const human = await fixture.run(["update", "blind"], { checker: new RunaCcCliChecker({ PATH: old }) });
    assert.match(
        human.stdout,
        /warning: blind's skills were not installed: this runa-cc writes outline version 2, and cookbooks reads version 4/,
    );
    assert.deepEqual(fixture.skills_runner.list_calls, []);

    const refused = fake_runa_cc("echo '{\"format\":\"runa-cc-outline\",\"version\":4,\"ok\":false,\"skills\":[]}'\nexit 1");
    const refused_run = await fixture.run(["update", "blind"], { checker: new RunaCcCliChecker({ PATH: refused }) });
    assert.match(
        refused_run.stdout,
        /warning: blind's skills were not installed: runa-cc refused the cookbook; run cookbooks check for its faults/,
    );
    assert.deepEqual(fixture.skills_runner.list_calls, []);

    const updated = await fixture.run(["update", "blind", "--json"]);
    assert.equal(updated.exit_code, 0, updated.stderr);
    assert.deepEqual((updated.json["updates"] as Record<string, unknown>[])[0]?.["skills_installed"], ["blind-s"]);
});

test("a cookbook whose manifest still has [skills] is refused", async () => {
    const source = path.join(fixture.work, "dated");
    fixture.write_files(source, {
        "cookbook.toml": `${manifest_text({ name: "dated" })}\n[skills]\ns = { path = "skills/s" }\n`,
        "main.runa": MAIN_RUNA,
    });
    const result = await fixture.run(["add", source, "--json"]);
    assert.equal((result.json["error"] as Record<string, unknown>)["code"], "manifest");
    assert.match(String((result.json["error"] as Record<string, unknown>)["message"]), /\[skills\] is no longer read/);
});
