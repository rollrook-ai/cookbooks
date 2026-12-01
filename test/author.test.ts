import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { RunaCcCliChecker } from "../src/checker.js";
import { CookbookSkills } from "../src/cookbook_skills.js";
import { Manifest } from "../src/manifest.js";
import { Fixture, skill_text } from "./fixture.js";

let fixture: Fixture;

beforeEach(() => {
    fixture = new Fixture();
});

afterEach(() => {
    fixture.dispose();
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

test("init scaffolds cookbook.toml, main.runa, skills/.gitkeep and README.md", async () => {
    const result = await fixture.run(["init", "My Book", "--json"]);
    assert.equal(result.exit_code, 0, result.stderr);
    const dir = path.join(fixture.project, "My Book");
    assert.deepEqual(result.json, {
        ok: true,
        command: "init",
        name: "my-book",
        dir,
        files: ["cookbook.toml", "main.runa", "skills/.gitkeep", "README.md"],
    });
    const manifest = Manifest.read(dir);
    assert.equal(manifest.name, "my-book");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.entry, "main.runa");
    const main = fs.readFileSync(path.join(dir, "main.runa"), "utf8");
    assert.match(main, /^from runa import Do, Start\n/);
    assert.match(main, /\ndef main\(\) -> None:\n {4}Do\("/);
    assert.match(main, /\nStart\(main\)\n$/);
    assert.match(fs.readFileSync(path.join(dir, "README.md"), "utf8"), /^# my-book\n/);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "cookbook.toml"), "utf8"), /\[skills\]/);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "README.md"), "utf8"), /\[skills\]/);
    const again = await fixture.run(["init", "My Book", "--json"]);
    assert.equal((again.json["error"] as Record<string, unknown>)["code"], "conflict");
    const named = await fixture.run(["init", "--name", "chosen"]);
    assert.equal(named.exit_code, 0);
    assert.equal(Manifest.read(fixture.project).name, "chosen");
});

test("skill add pins the skill repository as a submodule and reports its folder; skill remove drops an unreferenced one", async () => {
    const toolkit = fixture.make_repo({
        owner: "acme",
        name: "toolkit",
        map_files: {
            "skills/probe/SKILL.md": skill_text("probe-skill"),
            "skills/trace/SKILL.md": skill_text("trace"),
        },
    });
    const v1 = fixture.tag_and_push({ work: toolkit.work, tag: "v1" });
    fixture.commit_and_push({ work: toolkit.work, map_files: { "skills/probe/SKILL.md": `${skill_text("probe-skill")}\nv2\n` } });
    const book = path.join(fixture.project, "book");
    await fixture.run(["init", book]);
    const outside = await fixture.run(["skill", "add", toolkit.url, "--dir", book, "--json"]);
    assert.equal((outside.json["error"] as Record<string, unknown>)["code"], "usage");
    fixture.git(book, "init", "--quiet");
    const manifest_before = fs.readFileSync(path.join(book, "cookbook.toml"), "utf8");

    const added = await fixture.run(["skill", "add", "acme/toolkit@v1", "--path", "skills/probe", "--json"], { cwd: book });
    assert.equal(added.exit_code, 0, added.stderr);
    assert.deepEqual(added.json["skill"], {
        name: "probe-skill",
        folder: "skills/toolkit/skills/probe",
        submodule: "skills/toolkit",
        url: `file://${fixture.repos}/acme/toolkit.git`,
        ref: "v1",
        commit: v1,
    });
    assert.equal(fixture.git(path.join(book, "skills/toolkit"), "rev-parse", "HEAD"), v1);
    assert.match(fs.readFileSync(path.join(book, ".gitmodules"), "utf8"), /path = skills\/toolkit/);
    assert.equal(fs.readFileSync(path.join(book, "cookbook.toml"), "utf8"), manifest_before);
    assert.equal(fixture.git(book, "diff", "--cached", "--name-only"), ".gitmodules\nskills/toolkit");

    const second = await fixture.run(["skill", "add", "acme/toolkit/skills/trace", "--dir", book]);
    assert.equal(second.exit_code, 0, second.stderr);
    assert.match(second.stdout, /^Added skill trace in skills\/toolkit\/skills\/trace\n/);
    assert.match(second.stdout, /Declare it in a module at the cookbook's root: trace = Skill\("\.\/skills\/toolkit\/skills\/trace"\)/);

    const no_skill = await fixture.run(["skill", "add", "acme/toolkit", "--path", "nowhere", "--dir", book, "--json"]);
    assert.equal((no_skill.json["error"] as Record<string, unknown>)["code"], "manifest");
    assert.ok(fs.existsSync(path.join(book, "skills/toolkit")));

    fixture.checker.reference("book", "skills/toolkit/skills/trace");
    const referenced = await fixture.run(["skill", "rm", "toolkit", "--dir", book, "--json"]);
    assert.equal((referenced.json["error"] as Record<string, unknown>)["code"], "conflict");
    assert.match(String((referenced.json["error"] as Record<string, unknown>)["message"]), /still declare skills\/toolkit\/skills\/trace/);
    assert.ok(fs.existsSync(path.join(book, "skills/toolkit")));

    fixture.checker.reference("book");
    const dropped = await fixture.run(["skill", "remove", "skills/toolkit/", "--dir", book, "--json"]);
    assert.equal(dropped.exit_code, 0, dropped.stderr);
    assert.deepEqual(dropped.json["skill"], { submodule: "skills/toolkit" });
    assert.deepEqual(dropped.json["warnings"], []);
    assert.ok(!fs.existsSync(path.join(book, "skills/toolkit")));
    assert.ok(!fs.existsSync(path.join(book, ".git/modules/skills/toolkit")));

    const missing = await fixture.run(["skill", "rm", "toolkit", "--dir", book, "--json"]);
    assert.equal((missing.json["error"] as Record<string, unknown>)["code"], "not_found");
    const nested = await fixture.run(["skill", "rm", "skills/toolkit/skills", "--dir", book, "--json"]);
    assert.equal((nested.json["error"] as Record<string, unknown>)["code"], "usage");
});

test("a skill's declaration names a global after the skill and its path from the cookbook root", () => {
    assert.equal(
        CookbookSkills.declaration({ name: "frontend-design", folder: "skills/skills/skills/frontend-design" }),
        'frontend_design = Skill("./skills/skills/skills/frontend-design")',
    );
    assert.equal(
        CookbookSkills.declaration({ name: "3D Charts", folder: "skills/viz" }),
        'skill_3d_charts = Skill("./skills/viz")',
    );
});

test("skill remove without runa-cc removes the submodule and warns it did not check the references", async () => {
    const toolkit = fixture.make_repo({ name: "toolkit", map_files: { "SKILL.md": skill_text("toolkit") } });
    const book = path.join(fixture.project, "book");
    await fixture.run(["init", book]);
    fixture.git(book, "init", "--quiet");
    assert.equal((await fixture.run(["skill", "add", toolkit.url, "--dir", book])).exit_code, 0);
    const checker = new RunaCcCliChecker({ PATH: path.join(fixture.root, "empty-bin") });
    const removed = await fixture.run(["skill", "rm", "toolkit", "--dir", book], { checker });
    assert.equal(removed.exit_code, 0, removed.stderr);
    assert.match(removed.stdout, /Removed submodule skills\/toolkit\nwarning: did not check that no module declares a skill in skills\/toolkit: runa-cc is not on PATH/);
    assert.ok(!fs.existsSync(path.join(book, "skills/toolkit")));
});

test("check without runa-cc checks the manifest and reports the checker unavailable", async () => {
    await fixture.run(["init", "book"]);
    const book = path.join(fixture.project, "book");
    const checker = new RunaCcCliChecker({ PATH: path.join(fixture.root, "empty-bin") });
    const result = await fixture.run(["check", "book", "--json"], { checker });
    assert.equal(result.exit_code, 2);
    assert.equal(result.json["ok"], false);
    assert.equal(result.json["status"], "unavailable");
    assert.deepEqual(result.json["compiler"], { status: "unavailable", checker: "runa-cc", reason: "runa-cc is not on PATH" });
    const human = await fixture.run(["check"], { cwd: book, checker });
    assert.match(human.stdout, /warning: cannot compile-check: runa-cc is not on PATH/);
    assert.match(human.stdout, /book: manifest checked; not compiled \(checker unavailable\)/);
});

test("check treats a runa-cc that cannot read a directory as unavailable", async () => {
    await fixture.run(["init", "book"]);
    const bin = fake_runa_cc("echo \"runa-cc: cannot read $4: Is a directory (os error 21)\" >&2\nexit 2");
    const result = await fixture.run(["check", "book", "--json"], { checker: new RunaCcCliChecker({ PATH: bin }) });
    assert.equal(result.json["status"], "unavailable");
    const compiler = result.json["compiler"] as Record<string, unknown>;
    assert.match(String(compiler["reason"]), /cannot check a cookbook directory yet \(runa-cc: cannot read .*Is a directory/);
});

test("check reports runa-cc's diagnostics and the manifest's own problems", async () => {
    await fixture.run(["init", "book"]);
    const report = JSON.stringify({
        format: "runa-cc-diagnostics",
        version: 1,
        ok: false,
        diagnostics: [{
            code: "RL0014",
            severity: "error",
            message: "not a statement: say",
            file: "main.runa",
            span: { start: { line: 2, column: 3, offset: 12 }, end: { line: 2, column: 6, offset: 15 } },
        }],
    });
    const refusing = fake_runa_cc(`echo '${report}'\nexit 1`);
    const refused = await fixture.run(["check", "book", "--json"], { checker: new RunaCcCliChecker({ PATH: refusing }) });
    assert.equal(refused.exit_code, 1);
    assert.equal(refused.json["status"], "refused");
    assert.deepEqual((refused.json["compiler"] as Record<string, unknown>)["diagnostics"], [{
        code: "RL0014",
        severity: "error",
        message: "not a statement: say",
        file: "main.runa",
        line: 2,
        column: 3,
    }]);
    const human = await fixture.run(["check", "book"], { checker: new RunaCcCliChecker({ PATH: refusing }) });
    assert.match(human.stdout, /main\.runa:2:3: error RL0014: not a statement: say/);

    const clean = fake_runa_cc("echo '{\"format\":\"runa-cc-diagnostics\",\"ok\":true,\"diagnostics\":[]}'");
    const passed = await fixture.run(["check", "book", "--json"], { checker: new RunaCcCliChecker({ PATH: clean }) });
    assert.equal(passed.exit_code, 0);
    assert.equal(passed.json["ok"], true);

    const book = path.join(fixture.project, "book");
    fs.rmSync(path.join(book, "main.runa"));
    const broken = await fixture.run(["check", "book", "--json"], { checker: new RunaCcCliChecker({ PATH: clean }) });
    assert.equal(broken.exit_code, 1);
    assert.equal(broken.json["status"], "refused");
    assert.deepEqual((broken.json["manifest_problems"] as Record<string, unknown>[]).map((problem) => problem["severity"]), ["error"]);
});
