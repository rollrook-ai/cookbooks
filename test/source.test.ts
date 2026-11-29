import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SourceError } from "../src/errors.js";
import { SourceParser } from "../src/source.js";

const parser = new SourceParser({ cwd: os.tmpdir(), home: os.homedir() });

test("owner/repo is a GitHub source on the default branch", () => {
    const source = parser.parse("rollrook-ai/gwatch-cookbook");
    assert.equal(source.type, "github");
    assert.equal(source.location, "https://github.com/rollrook-ai/gwatch-cookbook.git");
    assert.equal(source.subpath, undefined);
    assert.equal(source.ref, undefined);
});

test("owner/repo/subpath@ref keeps the folder and the ref", () => {
    const source = parser.parse("rollrook-ai/cookbooks/gwatch/./cuda@v0.1.0");
    assert.equal(source.location, "https://github.com/rollrook-ai/cookbooks.git");
    assert.equal(source.subpath, "gwatch/cuda");
    assert.equal(source.ref, "v0.1.0");
    assert.equal(source.spec, "rollrook-ai/cookbooks/gwatch/./cuda");
});

test("a GitHub tree url gives the ref and folder", () => {
    const source = parser.parse("https://github.com/o/r/tree/main/cookbooks/a");
    assert.equal(source.type, "github");
    assert.equal(source.location, "https://github.com/o/r.git");
    assert.equal(source.ref, "main");
    assert.equal(source.subpath, "cookbooks/a");
});

test("git urls keep the @ of user@host and split a trailing @ref", () => {
    assert.deepEqual(SourceParser.split_ref("git@github.com:o/r.git"), { spec: "git@github.com:o/r.git", ref: undefined });
    const source = parser.parse("git@github.com:o/r.git@v2");
    assert.equal(source.type, "git");
    assert.equal(source.location, "git@github.com:o/r.git");
    assert.equal(source.ref, "v2");
    assert.equal(parser.parse("https://example.com/r.git@abc123").ref, "abc123");
});

test("a local directory is a local source, an absent explicit path is refused", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cookbooks-source-"));
    try {
        const local = new SourceParser({ cwd: path.dirname(dir), home: os.homedir() });
        const source = local.parse(`./${path.basename(dir)}`);
        assert.equal(source.type, "local");
        assert.equal(source.location, dir);
        assert.throws(() => local.parse("./does-not-exist"), SourceError);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a folder that leaves its repository is refused", () => {
    assert.throws(() => SourceParser.normalize_subpath("../x"), SourceError);
    assert.throws(() => parser.parse("not a source"), SourceError);
    assert.equal(SourceParser.repository_name("git@github.com:o/G-Watch.git"), "G-Watch");
});
