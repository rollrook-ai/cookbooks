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

/** Writes a new cookbook: cookbook.toml, main.runa with `task main` and `start main`, skills/ and a README. */
export class Scaffold {
    /** The version a new cookbook starts at. */
    static readonly VERSION_INITIAL = "0.1.0";
    private static readonly _SKILLS_KEEP = "skills/.gitkeep";
    private static readonly _README = "README.md";

    /**
     * Scaffold a cookbook in a directory, creating it when needed.
     *
     * @param options - the directory and the name, the directory's name made valid when undefined
     * @returns what was written
     * @throws ConflictError when the directory already holds a cookbook.toml
     * @throws UsageError when no valid name can be made
     */
    static init(options: { dir: string; name: string | undefined }): ScaffoldOutcome {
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
            [Manifest.MANIFEST_FILE, Scaffold._manifest(name)],
            [Manifest.ENTRY_DEFAULT, Scaffold._entry()],
            [Scaffold._SKILLS_KEEP, ""],
            [Scaffold._README, Scaffold._readme(name)],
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

    private static _manifest(name: string): string {
        return [
            "[cookbook]",
            `name = ${JSON.stringify(name)}`,
            `version = ${JSON.stringify(Scaffold.VERSION_INITIAL)}`,
            "description = \"\"",
            `entry = ${JSON.stringify(Manifest.ENTRY_DEFAULT)}`,
            "",
            "[dependencies]",
            "",
            "[skills]",
            "",
        ].join("\n");
    }

    private static _entry(): string {
        return [
            "task main",
            "  do \"Say what this cookbook is for, then do its first step.\"",
            "",
            "start main",
            "",
        ].join("\n");
    }

    private static _readme(name: string): string {
        return [
            `# ${name}`,
            "",
            "A Runa cookbook. Its program starts at `main.runa`; the skills it brings are listed under `[skills]` in `cookbook.toml`.",
            "",
            "## Usage",
            "",
            "    npx cookbooks add <owner>/<repo>",
            "",
            "To work on it, add a skill with `npx cookbooks skill add <owner>/<repo>` and check it with `npx cookbooks check`.",
            "",
        ].join("\n");
    }
}
