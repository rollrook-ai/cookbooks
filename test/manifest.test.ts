import assert from "node:assert/strict";
import { test } from "node:test";
import { ConflictError, ManifestError, NotFoundError } from "../src/errors.js";
import { Manifest } from "../src/manifest.js";

const TEXT = `[cookbook]
name = "gwatch-cuda-auto-optimization"
version = "0.1.0"
description = "Optimize a GPU kernel."
entry = "main.runa"
colour = "blue"

[dependencies]
runa-authoring = { git = "https://github.com/rollrook-ai/runa-authoring", ref = "v0.1.0" }
local-helper = { path = "../local-helper" }

# Skills pinned by submodule.
[skills]
gwatch-cuda-pc-sampling = { path = "skills/G-Watch/skills/gwatch-cuda-pc-sampling" }
`;

test("the contract's example manifest parses", () => {
    const manifest = Manifest.parse({ text: TEXT, origin: "cookbook.toml" });
    assert.equal(manifest.name, "gwatch-cuda-auto-optimization");
    assert.equal(manifest.entry, "main.runa");
    assert.deepEqual(manifest.map_dependencies.get("runa-authoring"), {
        kind: "git",
        git: "https://github.com/rollrook-ai/runa-authoring",
        ref: "v0.1.0",
    });
    assert.deepEqual(manifest.map_dependencies.get("local-helper"), { kind: "path", path: "../local-helper" });
    assert.equal(manifest.map_skills.get("gwatch-cuda-pc-sampling"), "skills/G-Watch/skills/gwatch-cuda-pc-sampling");
    assert.deepEqual(manifest.list_warnings, ["cookbook.toml: unknown key cookbook.colour"]);
});

test("entry defaults to main.runa", () => {
    const manifest = Manifest.parse({ text: "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\n", origin: "x" });
    assert.equal(manifest.entry, "main.runa");
    assert.equal(manifest.map_skills.size, 0);
});

test("names, versions, dependencies and skill folders are checked", () => {
    const list_bad = [
        "[cookbook]\nname = \"Bad\"\nversion = \"1.0.0\"\n",
        "[cookbook]\nname = \"a\"\nversion = \"1\"\n",
        "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\n[dependencies]\nb = { ref = \"x\" }\n",
        "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\n[skills]\ns = { path = \"../outside\" }\n",
        "not toml = = =",
    ];
    for (const text of list_bad) {
        assert.throws(() => Manifest.parse({ text, origin: "x" }), ManifestError, text);
    }
});

test("adding and removing a skill keeps the rest of the text", () => {
    const added = Manifest.with_skill({ text: TEXT, name: "xplain", folder: "skills/xplain" });
    assert.ok(added.includes("# Skills pinned by submodule."));
    assert.ok(added.includes("colour = \"blue\""));
    const manifest = Manifest.parse({ text: added, origin: "x" });
    assert.equal(manifest.map_skills.get("xplain"), "skills/xplain");
    assert.throws(() => Manifest.with_skill({ text: added, name: "xplain", folder: "skills/other" }), ConflictError);
    const removed = Manifest.without_skill({ text: added, name: "xplain" });
    assert.equal(removed, TEXT);
    assert.throws(() => Manifest.without_skill({ text: removed, name: "xplain" }), NotFoundError);
});

test("a manifest without [skills] gains the table", () => {
    const text = "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\n";
    const added = Manifest.with_skill({ text, name: "s", folder: "skills/s" });
    assert.equal(added, "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\n\n[skills]\ns = { path = \"skills/s\" }\n");
});
