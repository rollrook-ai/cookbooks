import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { NpxSkillsRunner, SkillFolder } from "../src/skills_runner.js";

test("npx skills is asked for Claude Code and Codex, without prompts", () => {
    assert.deepEqual(NpxSkillsRunner.add_args({ folder: "/abs/skill", is_global: false }), [
        "-y", "skills", "add", "/abs/skill", "--agent", "claude-code", "--agent", "codex", "--yes",
    ]);
    assert.deepEqual(NpxSkillsRunner.add_args({ folder: "/abs/skill", is_global: true }).slice(-1), ["--global"]);
    assert.deepEqual(NpxSkillsRunner.remove_args({ list_names: ["a", "b"], is_global: true }), [
        "-y", "skills", "remove", "a", "b", "--yes", "--global",
    ]);
});

test("a skill installs under its SKILL.md name, else its folder's", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cookbooks-skill-"));
    try {
        const named = path.join(dir, "folder-name");
        fs.mkdirSync(named);
        fs.writeFileSync(path.join(named, "SKILL.md"), "---\nname: \"real-name\"\ndescription: x\n---\nbody\n");
        assert.equal(SkillFolder.installed_name(named), "real-name");
        const bare = path.join(dir, "bare");
        fs.mkdirSync(bare);
        fs.writeFileSync(path.join(bare, "SKILL.md"), "# no frontmatter\n");
        assert.equal(SkillFolder.installed_name(bare), "bare");
        assert.equal(SkillFolder.is_skill(path.join(dir, "absent")), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
