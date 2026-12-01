import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Cli } from "../src/cli.js";

test("the version reported is the package's own", () => {
    const parsed: unknown = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    assert.ok(typeof parsed === "object" && parsed !== null && "version" in parsed);
    assert.equal(Cli.VERSION, parsed.version);
});
