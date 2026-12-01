import assert from "node:assert/strict";
import { test } from "node:test";
import { ManifestError } from "../src/errors.js";
import { Manifest } from "../src/manifest.js";

const TEXT = `[cookbook]
name = "gwatch-cuda-auto-optimization"
version = "0.1.0"
description = "Optimize a GPU kernel."
entry = "main.runa"
colour = "blue"

[dependencies]
runa-authoring = { git = "https://github.com/rollrook-ai/runa-authoring", ref = "v0.1.0" }
# A cookbook beside this one.
local-helper = { path = "../local-helper" }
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
    assert.deepEqual(manifest.list_warnings, ["cookbook.toml: unknown key cookbook.colour"]);
});

test("entry defaults to main.runa", () => {
    const manifest = Manifest.parse({ text: "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\n", origin: "x" });
    assert.equal(manifest.entry, "main.runa");
});

test("names, versions and dependencies are checked", () => {
    const list_bad = [
        "[cookbook]\nname = \"Bad\"\nversion = \"1.0.0\"\n",
        "[cookbook]\nname = \"a\"\nversion = \"1\"\n",
        "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\n[dependencies]\nb = { ref = \"x\" }\n",
        "not toml = = =",
    ];
    for (const text of list_bad) {
        assert.throws(() => Manifest.parse({ text, origin: "x" }), ManifestError, text);
    }
});

test("a [skills] table is refused, saying where skills are referenced now", () => {
    const text = "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\n\n[skills]\ns = { path = \"skills/s\" }\n";
    assert.throws(
        () => Manifest.parse({ text, origin: "cookbook.toml" }),
        (err: unknown) => err instanceof ManifestError && /\[skills\] is no longer read; declare each skill in the modules that use it as name = Skill\("\.\/path"\)/.test(err.message),
    );
});

test("giving a manifest a new identity rewrites name, version and description and keeps the rest", () => {
    const renamed = Manifest.with_identity({ text: TEXT, name: "my-book", version: "0.1.0", description: "Mine." });
    const manifest = Manifest.parse({ text: renamed, origin: "x" });
    assert.equal(manifest.name, "my-book");
    assert.equal(manifest.description, "Mine.");
    assert.equal(manifest.map_dependencies.size, 2);
    assert.ok(renamed.includes("colour = \"blue\""));
    assert.ok(renamed.includes("# A cookbook beside this one."));
    const bare = "[cookbook]\nname = \"a\"\nversion = \"2.0.0\"\n\n[dependencies]\n";
    assert.equal(
        Manifest.with_identity({ text: bare, name: "b", version: "0.1.0", description: "" }),
        "[cookbook]\nname = \"b\"\nversion = \"0.1.0\"\ndescription = \"\"\n\n[dependencies]\n",
    );
    const long = "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\ndescription = \"\"\"\nTwo\nlines.\n\"\"\"\nentry = \"main.runa\"\n";
    assert.equal(
        Manifest.with_identity({ text: long, name: "a", version: "1.0.0", description: "One." }),
        "[cookbook]\nname = \"a\"\nversion = \"1.0.0\"\ndescription = \"One.\"\nentry = \"main.runa\"\n",
    );
    assert.throws(
        () => Manifest.with_identity({ text: "[dependencies]\n", name: "a", version: "0.1.0", description: "" }),
        ManifestError,
    );
});
