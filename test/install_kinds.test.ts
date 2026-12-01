import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Fixture, MAIN_RUNA, manifest_text, skill_text } from "./fixture.js";

let fixture: Fixture;

beforeEach(() => {
    fixture = new Fixture();
});

afterEach(() => {
    fixture.dispose();
});

/** A cookbook repository with one skill at its root, and its install directory in the project. */
function make_book(name: string): { work: string; url: string; installed: string } {
    const repo = fixture.make_repo({
        name,
        map_files: {
            "cookbook.toml": manifest_text({ name, skills: ["s = { path = \"skills/s\" }"] }),
            "main.runa": MAIN_RUNA,
            "skills/s/SKILL.md": skill_text(`${name}-s`),
        },
    });
    return { ...repo, installed: path.join(fixture.project, ".cookbooks", name) };
}

function error_of(json: Record<string, unknown>): Record<string, unknown> {
    return json["error"] as Record<string, unknown>;
}

function first_update(json: Record<string, unknown>): Record<string, unknown> {
    return (json["updates"] as Record<string, unknown>[])[0] ?? {};
}

test("a repository root is cloned in place: the default branch and a branch track origin, a commit is detached", async () => {
    const book = make_book("tracked");
    const first_commit = fixture.git(book.work, "rev-parse", "HEAD");
    fixture.git(book.work, "checkout", "--quiet", "-b", "dev");
    const dev_commit = fixture.commit_and_push({ work: book.work, map_files: { "dev.txt": "dev\n" } });
    fixture.git(book.work, "push", "--quiet", "origin", "dev");
    fixture.git(book.work, "checkout", "--quiet", "main");

    const result = await fixture.run(["add", book.url, "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    assert.equal((result.json["cookbook"] as Record<string, unknown>)["install"], "repository");
    assert.equal(fixture.git(book.installed, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(fixture.git(book.installed, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/main");
    assert.equal(fixture.git(book.installed, "remote", "get-url", "origin"), book.url);

    assert.equal((await fixture.run(["add", `${book.url}@dev`])).exit_code, 0);
    assert.equal(fixture.git(book.installed, "rev-parse", "--abbrev-ref", "HEAD"), "dev");
    assert.equal(fixture.git(book.installed, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/dev");
    assert.equal(fixture.git(book.installed, "rev-parse", "HEAD"), dev_commit);

    assert.equal((await fixture.run(["add", `${book.url}@${first_commit}`])).exit_code, 0);
    assert.equal(fixture.git(book.installed, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(fixture.git(book.installed, "rev-parse", "HEAD"), first_commit);
    assert.equal(fixture.read_lock(fixture.project_lock).cookbooks["tracked"]?.["ref"], first_commit);
});

test("submodules marked shallow in .gitmodules are cloned shallow", async () => {
    const repos = fixture.make_cookbook_with_submodule({ name: "shallow" });
    fixture.commit_and_push({ work: repos.skill_work, map_files: { "README.md": "two\n" } });
    fixture.git(path.join(repos.cookbook_work, "skills/toolkit"), "pull", "--quiet", "origin", "main");
    fixture.git(repos.cookbook_work, "config", "-f", ".gitmodules", "submodule.skills/toolkit.shallow", "true");
    fixture.git(repos.cookbook_work, "add", "-A");
    fixture.git(repos.cookbook_work, "commit", "--quiet", "-m", "shallow toolkit");
    fixture.git(repos.cookbook_work, "push", "--quiet", "origin", "HEAD:main");
    const result = await fixture.run(["add", repos.cookbook_url]);
    assert.equal(result.exit_code, 0, result.stderr);
    const submodule = path.join(fixture.project, ".cookbooks/shallow/skills/toolkit");
    assert.equal(fixture.git(submodule, "rev-parse", "--is-shallow-repository"), "true");
    assert.equal(fixture.git(submodule, "rev-parse", "HEAD"), fixture.git(repos.skill_work, "rev-parse", "HEAD"));
});

test("update of a repository refuses tracked changes, naming them, and --force discards them", async () => {
    const book = make_book("edited");
    assert.equal((await fixture.run(["add", book.url])).exit_code, 0);
    const upstream = fixture.commit_and_push({ work: book.work, map_files: { "notes.md": "upstream\n" } });
    fs.appendFileSync(path.join(book.installed, "main.runa"), "\n");
    fs.writeFileSync(path.join(book.installed, "scratch.txt"), "untracked\n");
    fixture.skills_runner.clear();

    const refused = await fixture.run(["update", "edited", "--json"]);
    assert.equal(refused.exit_code, 1);
    assert.equal(error_of(refused.json)["code"], "conflict");
    assert.match(String(error_of(refused.json)["message"]), /uncommitted changes in main\.runa;/);
    assert.notEqual(fixture.git(book.installed, "rev-parse", "HEAD"), upstream);

    const forced = await fixture.run(["update", "edited", "--force", "--json"]);
    assert.equal(forced.exit_code, 0, forced.stderr);
    assert.equal(first_update(forced.json)["status"], "updated");
    assert.equal(first_update(forced.json)["install"], "repository");
    assert.equal(first_update(forced.json)["to"], upstream);
    assert.equal(fixture.git(book.installed, "status", "--porcelain", "--untracked-files=no"), "");
    assert.ok(fs.existsSync(path.join(book.installed, "scratch.txt")));
    assert.deepEqual(fixture.skills_runner.list_calls, []);
});

test("update of a repository fast-forwards its branch, keeps unpushed commits and refuses a diverged branch", async () => {
    const book = make_book("authored");
    assert.equal((await fixture.run(["add", book.url])).exit_code, 0);
    fs.writeFileSync(path.join(book.installed, "scratch.txt"), "untracked\n");
    const upstream = fixture.commit_and_push({ work: book.work, map_files: { "skills/s/SKILL.md": `${skill_text("authored-s")}\nMore.\n` } });
    fixture.skills_runner.clear();

    const moved = await fixture.run(["update", "--json"]);
    assert.equal(moved.exit_code, 0, moved.stderr);
    assert.equal(first_update(moved.json)["to"], upstream);
    assert.deepEqual(first_update(moved.json)["skills_installed"], ["authored-s"]);
    assert.equal(fixture.git(book.installed, "rev-parse", "--abbrev-ref", "HEAD"), "main");

    fixture.write_files(book.installed, { "local.md": "mine\n" });
    fixture.git(book.installed, "add", "local.md");
    fixture.git(book.installed, "commit", "--quiet", "-m", "local");
    const local_commit = fixture.git(book.installed, "rev-parse", "HEAD");
    const kept = await fixture.run(["update", "authored", "--json"]);
    assert.equal(kept.exit_code, 0, kept.stderr);
    assert.equal(first_update(kept.json)["to"], local_commit);
    assert.equal(fixture.read_lock(fixture.project_lock).cookbooks["authored"]?.["commit"], local_commit);

    const other = fixture.commit_and_push({ work: book.work, map_files: { "other.md": "theirs\n" } });
    const diverged = await fixture.run(["update", "authored", "--json"]);
    assert.equal(diverged.exit_code, 1);
    assert.equal(error_of(diverged.json)["code"], "conflict");
    assert.match(String(error_of(diverged.json)["message"]), /diverged/);
    assert.equal(fixture.git(book.installed, "rev-parse", "HEAD"), local_commit);

    const reset = await fixture.run(["update", "authored", "--force", "--json"]);
    assert.equal(reset.exit_code, 0, reset.stderr);
    assert.equal(fixture.git(book.installed, "rev-parse", "HEAD"), other);
});

test("update of a repository at a tag moves to a newer tag in place, and an unchanged one does nothing", async () => {
    const book = make_book("released");
    fixture.tag_and_push({ work: book.work, tag: "v1" });
    assert.equal((await fixture.run(["add", `${book.url}@v1`])).exit_code, 0);
    const inode = fs.statSync(path.join(book.installed, ".git")).ino;
    const unchanged = await fixture.run(["update", "released", "--json"]);
    assert.equal(first_update(unchanged.json)["status"], "unchanged");
    fixture.commit_and_push({ work: book.work, map_files: { "cookbook.toml": manifest_text({ name: "released", version: "0.2.0", skills: ["s = { path = \"skills/s\" }"] }) } });
    const second = fixture.tag_and_push({ work: book.work, tag: "v2" });
    const moved = await fixture.run(["update", "released@v2", "--json"]);
    assert.equal(moved.exit_code, 0, moved.stderr);
    assert.equal(fixture.git(book.installed, "rev-parse", "HEAD"), second);
    assert.equal(fixture.git(book.installed, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(fs.statSync(path.join(book.installed, ".git")).ino, inode);
    assert.equal(fixture.read_lock(fixture.project_lock).cookbooks["released"]?.["version"], "0.2.0");
});

test("remove and a second add refuse a repository holding local work, unless --force", async () => {
    const book = make_book("precious");
    assert.equal((await fixture.run(["add", book.url])).exit_code, 0);
    fs.appendFileSync(path.join(book.installed, "main.runa"), "\n");
    const changed = await fixture.run(["rm", "precious", "--json"]);
    assert.equal(error_of(changed.json)["code"], "conflict");
    assert.match(String(error_of(changed.json)["message"]), /uncommitted changes in main\.runa/);
    const readded = await fixture.run(["add", book.url, "--json"]);
    assert.equal(error_of(readded.json)["code"], "conflict");
    assert.ok(fs.readFileSync(path.join(book.installed, "main.runa"), "utf8").endsWith("\n\n"));

    fixture.git(book.installed, "checkout", "--quiet", "--", "main.runa");
    fs.writeFileSync(path.join(book.installed, "draft.md"), "draft\n");
    assert.match(String(error_of((await fixture.run(["rm", "precious", "--json"])).json)["message"]), /untracked files draft\.md/);
    fs.rmSync(path.join(book.installed, "draft.md"));

    fixture.write_files(book.installed, { "local.md": "mine\n" });
    fixture.git(book.installed, "add", "local.md");
    fixture.git(book.installed, "commit", "--quiet", "-m", "local");
    assert.match(String(error_of((await fixture.run(["rm", "precious", "--json"])).json)["message"]), /1 commit on no remote branch or tag/);

    const forced = await fixture.run(["rm", "precious", "--force", "--json"]);
    assert.equal(forced.exit_code, 0, forced.stderr);
    assert.ok(!fs.existsSync(book.installed));
});

test("add --link links a local directory; update re-syncs its skills; remove takes only the link", async () => {
    const source = path.join(fixture.work, "linked");
    fixture.write_files(source, {
        "cookbook.toml": manifest_text({
            name: "linked",
            dependencies: ["sibling = { path = \"../sibling\" }"],
            skills: ["s = { path = \"skills/s\" }"],
        }),
        "main.runa": MAIN_RUNA,
        "skills/s/SKILL.md": skill_text("linked-s"),
    });
    const sibling = path.join(fixture.work, "sibling");
    fixture.write_files(sibling, { "cookbook.toml": manifest_text({ name: "sibling" }), "main.runa": MAIN_RUNA });
    const installed = path.join(fixture.project, ".cookbooks", "linked");

    const result = await fixture.run(["add", source, "--link", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    assert.equal((result.json["cookbook"] as Record<string, unknown>)["install"], "link");
    assert.ok(fs.lstatSync(installed).isSymbolicLink());
    assert.equal(fs.readlinkSync(installed), source);
    assert.equal(fixture.read_lock(fixture.project_lock).cookbooks["sibling"]?.["install"], "link");
    assert.ok(fs.lstatSync(path.join(fixture.project, ".cookbooks", "sibling")).isSymbolicLink());

    fs.appendFileSync(path.join(source, "main.runa"), "\n");
    fixture.skills_runner.clear();
    const updated = await fixture.run(["update", "linked", "--json"]);
    assert.equal(updated.exit_code, 0, updated.stderr);
    assert.deepEqual(first_update(updated.json)["skills_installed"], ["linked-s"]);
    assert.deepEqual(fixture.skills_runner.list_added_folders, [path.join(installed, "skills/s")]);
    assert.ok(fs.lstatSync(installed).isSymbolicLink());
    assert.ok(fs.readFileSync(path.join(source, "main.runa"), "utf8").endsWith("\n\n"));

    const human = await fixture.run(["ls"]);
    assert.match(human.stdout, new RegExp(`linked 0\\.1\\.0 .*link to ${source}`));

    const removed = await fixture.run(["rm", "linked", "--json"]);
    assert.equal(removed.exit_code, 0, removed.stderr);
    assert.ok(fs.lstatSync(installed, { throwIfNoEntry: false }) === undefined);
    assert.ok(fs.existsSync(path.join(source, "cookbook.toml")));
    assert.ok(fs.existsSync(path.join(sibling, "cookbook.toml")));
    assert.deepEqual(fixture.read_lock(fixture.project_lock).cookbooks, {});
});

test("a cookbook made in its own install directory is registered where it is, updated in place and never deleted", async () => {
    const installed = path.join(fixture.project, ".cookbooks", "mine");
    fixture.write_files(installed, {
        "cookbook.toml": manifest_text({ name: "mine", skills: ["s = { path = \"skills/s\" }"] }),
        "main.runa": MAIN_RUNA,
        "skills/s/SKILL.md": skill_text("mine-s"),
    });

    const result = await fixture.run(["add", installed, "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    assert.equal((result.json["cookbook"] as Record<string, unknown>)["install"], "authored");
    assert.ok(fs.lstatSync(installed).isDirectory());
    assert.ok(!fs.lstatSync(installed).isSymbolicLink());
    assert.equal(fixture.read_lock(fixture.project_lock).cookbooks["mine"]?.["install"], "authored");

    fs.appendFileSync(path.join(installed, "main.runa"), "\n# mine\n");
    const updated = await fixture.run(["update", "mine", "--json"]);
    assert.equal(updated.exit_code, 0, updated.stderr);
    assert.ok(fs.readFileSync(path.join(installed, "main.runa"), "utf8").endsWith("# mine\n"));

    const removed = await fixture.run(["rm", "mine", "--json"]);
    assert.equal(removed.exit_code, 0, removed.stderr);
    assert.ok(fs.existsSync(path.join(installed, "main.runa")));
    assert.deepEqual(fixture.read_lock(fixture.project_lock).cookbooks, {});
});

test("add --link refuses a source that is not on this machine", async () => {
    const book = make_book("remote");
    const result = await fixture.run(["add", book.url, "--link", "--json"]);
    assert.equal(result.exit_code, 1);
    assert.equal(error_of(result.json)["code"], "usage");
});

test("list and info show the install kind and whether a repository is dirty", async () => {
    const book = make_book("shown");
    assert.equal((await fixture.run(["add", book.url])).exit_code, 0);
    const clean = await fixture.run(["ls", "--json"]);
    const list_clean = clean.json["cookbooks"] as Record<string, unknown>[];
    assert.equal(list_clean[0]?.["install"], "repository");
    assert.equal(list_clean[0]?.["dirty"], false);

    fs.appendFileSync(path.join(book.installed, "main.runa"), "\n");
    const dirty = await fixture.run(["ls", "--json"]);
    assert.equal((dirty.json["cookbooks"] as Record<string, unknown>[])[0]?.["dirty"], true);
    assert.match((await fixture.run(["ls"])).stdout, /shown 0\.1\.0 .* repository, uncommitted changes/);
    const info = await fixture.run(["info", "shown", "--json"]);
    assert.equal((info.json["cookbook"] as Record<string, unknown>)["dirty"], true);
    assert.match((await fixture.run(["info", "shown"])).stdout, /Install: +repository, uncommitted changes/);

    const copy_source = path.join(fixture.work, "copied");
    fixture.write_files(copy_source, { "cookbook.toml": manifest_text({ name: "copied" }), "main.runa": MAIN_RUNA });
    assert.equal((await fixture.run(["add", copy_source])).exit_code, 0);
    const copied = await fixture.run(["info", "copied", "--json"]);
    assert.equal((copied.json["cookbook"] as Record<string, unknown>)["install"], "copy");
    assert.equal((copied.json["cookbook"] as Record<string, unknown>)["dirty"], null);
});

test("a lock entry written before the install kind was recorded reads as a copy", async () => {
    const source = path.join(fixture.work, "old");
    fixture.write_files(source, { "cookbook.toml": manifest_text({ name: "old" }), "main.runa": MAIN_RUNA });
    assert.equal((await fixture.run(["add", source])).exit_code, 0);
    const lock = fixture.read_lock(fixture.project_lock);
    delete lock.cookbooks["old"]?.["install"];
    fs.writeFileSync(fixture.project_lock, JSON.stringify(lock));
    const listed = await fixture.run(["ls", "--json"]);
    assert.equal((listed.json["cookbooks"] as Record<string, unknown>[])[0]?.["install"], "copy");
});
