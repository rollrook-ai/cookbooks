import fs from "node:fs";
import path from "node:path";
import { ConflictError, UsageError } from "./errors.js";
import { Manifest } from "./manifest.js";

/** The result of scaffolding a cookbook. */
export interface ScaffoldOutcome {
    /** The cookbook's root. */
    dir: string;
    /** Its name in cookbook.toml. */
    name: string;
    /** The files written, from the root; files already there are left alone and not listed. */
    list_files: string[];
}

/** Writes a new cookbook: cookbook.toml, main.runa with a task `main` and `Start(main)`, skills/ and a README. */
export class Scaffold {
    /** The version a new cookbook starts at. */
    static readonly VERSION_INITIAL = "0.1.0";
    private static readonly _SKILLS_KEEP = "skills/.gitkeep";
    /** The README's file name at a cookbook's root. */
    static readonly README_FILE = "README.md";

    /**
     * Scaffold a cookbook in a directory, creating it when needed.
     *
     * @param options - the directory, the name (the directory's name made valid when undefined) and what
     *     the cookbook is for (empty when undefined)
     * @returns what was written
     * @throws ConflictError when the directory already holds a cookbook.toml
     * @throws UsageError when no valid name can be made
     */
    static init(options: { dir: string; name: string | undefined; description?: string }): ScaffoldOutcome {
        const dir = path.resolve(options.dir);
        const name = options.name ?? Scaffold.name_from_dir(dir);
        if (!Manifest.is_valid_name(name)) {
            throw new UsageError(
                `${name} is not a valid cookbook name (lowercase letters, digits and -, starting with a letter); pass --name`,
            );
        }
        if (fs.existsSync(path.join(dir, Manifest.MANIFEST_FILE))) {
            throw new ConflictError(`${dir} already holds a ${Manifest.MANIFEST_FILE}`);
        }
        const map_files = new Map<string, string>([
            [Manifest.MANIFEST_FILE, Scaffold._manifest({ name, description: options.description ?? "" })],
            [Manifest.ENTRY_DEFAULT, Scaffold._entry()],
            [Scaffold._SKILLS_KEEP, ""],
            [Scaffold.README_FILE, Scaffold.readme({ name, description: options.description ?? "" })],
        ]);
        const list_files: string[] = [];
        for (const [relative, content] of map_files) {
            const file = path.join(dir, relative);
            if (fs.existsSync(file)) {
                continue;
            }
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, content);
            list_files.push(relative);
        }
        return {
            dir,
            name,
            list_files,
        };
    }

    /**
     * A cookbook name made from a directory's name.
     *
     * @param dir - the directory
     * @returns its name lowercased, other characters turned to `-`
     */
    static name_from_dir(dir: string): string {
        return path.basename(dir)
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "");
    }

    /**
     * The README a new cookbook starts with.
     *
     * @param options - the cookbook's name, and what it is for, its own paragraph unless empty
     * @returns the README's text
     */
    static readme(options: { name: string; description: string }): string {
        return [
            `# ${options.name}`,
            "",
            ...(options.description === "" ? [] : [options.description, ""]),
            "A Runa cookbook. Its program starts at `main.runa`; the skills it brings are the folders under `skills/` its modules declare,"
                + " each as a global such as `design = Skill(\"./skills/<repo>/<folder>\")` that an f-string names as `{design}`.",
            "",
            "## Usage",
            "",
            "    npx @rollrook-ai/cookbooks add <owner>/<repo>",
            "",
            "To work on it, add a skill with `npx @rollrook-ai/cookbooks skill add <owner>/<repo>` and check it with `npx @rollrook-ai/cookbooks check`.",
            "",
        ].join("\n");
    }

    private static _manifest(options: { name: string; description: string }): string {
        return [
            "[cookbook]",
            `name = ${JSON.stringify(options.name)}`,
            `version = ${JSON.stringify(Scaffold.VERSION_INITIAL)}`,
            `description = ${JSON.stringify(options.description)}`,
            `entry = ${JSON.stringify(Manifest.ENTRY_DEFAULT)}`,
            "",
            "[dependencies]",
            "",
        ].join("\n");
    }

    private static _entry(): string {
        return [
            "from runa import Do, Start",
            "",
            "",
            "def main() -> None:",
            "    Do(\"Say what this cookbook is for, then do its first step.\")",
            "",
            "",
            "Start(main)",
            "",
        ].join("\n");
    }

}
