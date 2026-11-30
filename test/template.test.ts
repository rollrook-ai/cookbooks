import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Manifest } from "../src/manifest.js";
import { Fixture, MAIN_RUNA, manifest_text } from "./fixture.js";

let fixture: Fixture;

beforeEach(() => {
    fixture = new Fixture();
});

afterEach(() => {
    fixture.dispose();
});

function error_of(json: Record<string, unknown>): Record<string, unknown> {
    return json["error"] as Record<string, unknown>;
}

test("templates lists the built-in templates", async () => {
    const result = await fixture.run(["templates", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    const list_templates = result.json["templates"] as Record<string, unknown>[];
    assert.deepEqual(list_templates.map((template) => template["name"]), ["minimal", "bye-world"]);
    assert.equal(list_templates[0]?.["source"], null);
    assert.equal(list_templates[1]?.["source"], "rollrook-ai/bye-world");
});

test("init from the minimal template makes a committed repository with the new identity", async () => {
    const result = await fixture.run(["init", "Fresh Book", "--template", "minimal", "--description", "Tidy issues.", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    const dir = path.join(fixture.project, "Fresh Book");
    assert.equal(result.json["name"], "fresh-book");
    assert.equal(result.json["dir"], dir);
    assert.deepEqual(result.json["files"], ["README.md", "cookbook.toml", "main.runa", "skills/.gitkeep"]);
    assert.deepEqual(result.json["template"], { name: "minimal", source: null, commit: null });
    assert.deepEqual(result.json["submodules"], []);
    assert.equal(result.json["branch"], "main");
    const manifest = Manifest.read(dir);
    assert.equal(manifest.name, "fresh-book");
    assert.equal(manifest.description, "Tidy issues.");
    assert.equal(fixture.git(dir, "rev-parse", "HEAD"), result.json["commit"]);
    assert.equal(fixture.git(dir, "symbolic-ref", "--short", "HEAD"), "main");
    assert.equal(fixture.git(dir, "status", "--porcelain"), "");
    assert.match(fs.readFileSync(path.join(dir, "README.md"), "utf8"), /^# fresh-book\n\nTidy issues\.\n/);
});

test("init from a repository keeps its files and pins its skill submodules at the same commits", async () => {
    const template = fixture.make_cookbook_with_submodule({ name: "starter" });
    fixture.commit_and_push({ work: template.cookbook_work, map_files: { "notes/plan.md": "plan\n" } });
    const template_commit = fixture.tag_and_push({ work: template.cookbook_work, tag: "v1" });
    fixture.commit_and_push({ work: template.cookbook_work, map_files: { "later.md": "after v1\n" } });
    const skill_commit = fixture.git(path.join(template.cookbook_work, "skills/toolkit"), "rev-parse", "HEAD");
    fixture.commit_and_push({ work: template.skill_work, map_files: { "README.md": "moved on\n" } });

    const result = await fixture.run(["init", "mine", "--template", "owner/starter@v1", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    const dir = path.join(fixture.project, "mine");
    assert.deepEqual(result.json["template"], { name: null, source: "owner/starter@v1", commit: template_commit });
    assert.deepEqual(result.json["submodules"], [{
        path: "skills/toolkit",
        url: template.skill_url,
        commit: skill_commit,
    }]);
    assert.deepEqual(result.json["files"], [".gitmodules", "README.md", "cookbook.toml", "main.runa", "notes/plan.md"]);
    const manifest = Manifest.read(dir);
    assert.equal(manifest.name, "mine");
    assert.equal(manifest.description, "");
    assert.equal(manifest.map_skills.get("probe"), "skills/toolkit/skills/probe");
    assert.ok(fs.existsSync(path.join(dir, "skills/toolkit/skills/probe/SKILL.md")));
    assert.ok(!fs.existsSync(path.join(dir, "later.md")));
    assert.equal(fixture.git(dir, "rev-parse", "HEAD:skills/toolkit"), skill_commit);
    assert.equal(fixture.git(path.join(dir, "skills/toolkit"), "rev-parse", "HEAD"), skill_commit);
    assert.equal(fixture.git(dir, "rev-list", "--count", "HEAD"), "1");
    assert.equal(fixture.git(dir, "remote"), "");
    assert.equal(fixture.git(dir, "status", "--porcelain"), "");

    const checked = await fixture.run(["check", dir, "--json"]);
    assert.deepEqual(checked.json["manifest_problems"], []);
});

test("init from directories: a plain one is copied whole, a work tree as git sees it", async () => {
    const plain = path.join(fixture.work, "plain");
    fixture.write_files(plain, {
        "cookbook.toml": manifest_text({ name: "plain" }),
        "main.runa": MAIN_RUNA,
        "steps/more.runa": MAIN_RUNA,
    });
    const from_plain = await fixture.run(["init", "one", "--template", plain, "--name", "first-book", "--json"]);
    assert.equal(from_plain.exit_code, 0, from_plain.stderr);
    assert.deepEqual(from_plain.json["files"], ["README.md", "cookbook.toml", "main.runa", "steps/more.runa"]);
    assert.equal(Manifest.read(path.join(fixture.project, "one")).name, "first-book");

    const tree = fixture.make_repo({
        name: "tree",
        map_files: {
            ".gitignore": "out/\n",
            "cookbook.toml": manifest_text({ name: "tree" }),
            "main.runa": MAIN_RUNA,
        },
    });
    fixture.write_files(tree.work, { "draft.runa": MAIN_RUNA, "out/ignored.txt": "x\n" });
    const from_tree = await fixture.run(["init", "two", "--template", tree.work, "--json"]);
    assert.equal(from_tree.exit_code, 0, from_tree.stderr);
    assert.deepEqual(from_tree.json["files"], [".gitignore", "README.md", "cookbook.toml", "draft.runa", "main.runa"]);
    assert.equal((from_tree.json["template"] as Record<string, unknown>)["commit"], fixture.git(tree.work, "rev-parse", "HEAD"));
});

test("init from a template refuses a busy directory and leaves nothing behind when the template is no cookbook", async () => {
    fixture.write_files(fixture.project, { "taken/file.txt": "x\n" });
    const busy = await fixture.run(["init", "taken", "--template", "minimal", "--json"]);
    assert.equal(error_of(busy.json)["code"], "conflict");
    assert.ok(fs.existsSync(path.join(fixture.project, "taken/file.txt")));

    const not_a_cookbook = fixture.make_repo({ owner: "acme", name: "notes", map_files: { "README.md": "notes\n" } });
    assert.ok(not_a_cookbook.url.length > 0);
    const refused = await fixture.run(["init", "fresh", "--template", "acme/notes", "--json"]);
    assert.equal(error_of(refused.json)["code"], "manifest");
    assert.ok(!fs.existsSync(path.join(fixture.project, "fresh")));

    const bad_name = await fixture.run(["init", "fresh", "--template", "minimal", "--name", "Bad Name", "--json"]);
    assert.equal(error_of(bad_name.json)["code"], "usage");
});
