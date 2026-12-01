import fs from "node:fs";
import path from "node:path";
import { parse as parse_toml } from "smol-toml";
import { ManifestError } from "./errors.js";

/** A dependency of a cookbook as cookbook.toml writes it. */
export type DependencySpec =
    | { kind: "git"; git: string; ref: string | undefined }
    | { kind: "path"; path: string };

/** A cookbook.toml, read and checked against the contract in runa-cc's docs/modules.md. */
export interface CookbookManifest {
    /** `cookbook.name`. */
    name: string;
    /** `cookbook.version`. */
    version: string;
    /** `cookbook.description`, empty when left out. */
    description: string;
    /** `cookbook.entry`, `main.runa` when left out. */
    entry: string;
    /** `[dependencies]`, by name. */
    map_dependencies: Map<string, DependencySpec>;
    /** Unknown keys and other things worth saying that do not refuse the manifest. */
    list_warnings: string[];
}

/** Reads, checks and edits cookbook.toml. */
export class Manifest {
    /** The manifest's file name at a cookbook's root. */
    static readonly MANIFEST_FILE = "cookbook.toml";
    /** The entry module when `cookbook.entry` is left out. */
    static readonly ENTRY_DEFAULT = "main.runa";
    private static readonly _PATTERN_NAME = /^[a-z][a-z0-9-]{0,63}$/;
    private static readonly _PATTERN_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
    private static readonly _PATTERN_TABLE_HEADER = /^\s*\[/;
    private static readonly _PATTERN_COOKBOOK_HEADER = /^\s*\[cookbook\]\s*(#.*)?$/;
    private static readonly _LIST_MULTILINE_DELIMITERS = ["\"\"\"", "'''"];
    private static readonly _SET_COOKBOOK_KEYS = new Set(["name", "version", "description", "entry"]);
    private static readonly _SET_TOP_KEYS = new Set(["cookbook", "dependencies"]);
    private static readonly _KEY_SKILLS = "skills";

    /**
     * Whether a string is a valid cookbook name.
     *
     * @param name - the candidate
     * @returns true for lowercase letters, digits and `-`, 1 to 64, starting with a letter
     */
    static is_valid_name(name: string): boolean {
        return Manifest._PATTERN_NAME.test(name);
    }

    /**
     * Read the cookbook.toml at a cookbook's root.
     *
     * @param dir - the cookbook's root
     * @returns the checked manifest
     * @throws ManifestError when the file is missing, is not TOML or breaks the contract
     */
    static read(dir: string): CookbookManifest {
        const file = path.join(dir, Manifest.MANIFEST_FILE);
        if (!fs.existsSync(file)) {
            throw new ManifestError(`no ${Manifest.MANIFEST_FILE} in ${dir}`);
        }
        return Manifest.parse({
            text: fs.readFileSync(file, "utf8"),
            origin: file,
        });
    }

    /**
     * Parse and check the text of a cookbook.toml.
     *
     * @param options - the text and where it came from, for messages
     * @returns the checked manifest
     * @throws ManifestError when the text is not TOML or breaks the contract
     */
    static parse(options: { text: string; origin: string }): CookbookManifest {
        let document: Record<string, unknown> = {};
        try {
            document = parse_toml(options.text);
        } catch (err: unknown) {
            if (err instanceof Error) {
                throw new ManifestError(`${options.origin} is not valid TOML: ${err.message}`, err);
            }
            throw err;
        }
        if (document[Manifest._KEY_SKILLS] !== undefined) {
            throw new ManifestError(
                `${options.origin}: [skills] is no longer read; declare each skill in the modules that use it`
                + " as name = Skill(\"./path\"), and delete [skills]",
            );
        }
        const list_warnings: string[] = [];
        for (const key of Object.keys(document)) {
            if (!Manifest._SET_TOP_KEYS.has(key)) {
                list_warnings.push(`${options.origin}: unknown key ${key}`);
            }
        }
        const cookbook = Manifest._table({ value: document["cookbook"], key: "cookbook", origin: options.origin });
        for (const key of Object.keys(cookbook)) {
            if (!Manifest._SET_COOKBOOK_KEYS.has(key)) {
                list_warnings.push(`${options.origin}: unknown key cookbook.${key}`);
            }
        }
        const name = cookbook["name"];
        if (typeof name !== "string" || !Manifest.is_valid_name(name)) {
            throw new ManifestError(
                `${options.origin}: cookbook.name must be lowercase letters, digits and -, 1 to 64, starting with a letter`,
            );
        }
        const version = cookbook["version"];
        if (typeof version !== "string" || !Manifest._PATTERN_SEMVER.test(version)) {
            throw new ManifestError(`${options.origin}: cookbook.version must be semver, such as 0.1.0`);
        }
        const description = Manifest._optional_string({ table: cookbook, key: "description", origin: options.origin }) ?? "";
        const entry = Manifest._optional_string({ table: cookbook, key: "entry", origin: options.origin }) ?? Manifest.ENTRY_DEFAULT;
        return {
            name,
            version,
            description,
            entry,
            map_dependencies: Manifest._dependencies({ value: document["dependencies"], origin: options.origin }),
            list_warnings,
        };
    }

    /**
     * Give a manifest's text another cookbook's identity: its `[cookbook]` name, version and description
     * replaced, or added when missing, and everything else kept as written.
     *
     * @param options - the manifest text, and the name, version and description to write
     * @returns the new text
     * @throws ManifestError when the text has no `[cookbook]` table
     */
    static with_identity(options: { text: string; name: string; version: string; description: string }): string {
        const list_lines = options.text.split("\n");
        const header_index = list_lines.findIndex((text_line) => Manifest._PATTERN_COOKBOOK_HEADER.test(text_line));
        if (header_index < 0) {
            throw new ManifestError(`no [cookbook] table in ${Manifest.MANIFEST_FILE}`);
        }
        const map_values = new Map<string, string>([
            ["name", options.name],
            ["version", options.version],
            ["description", options.description],
        ]);
        for (const [key, value] of map_values) {
            const end_index = Manifest._section_end({ list_lines, header_index });
            const line = `${key} = ${JSON.stringify(value)}`;
            const entry_index = Manifest._entry_index({ list_lines, header_index, end_index, name: key });
            if (entry_index < 0) {
                let insert_index = end_index;
                while (insert_index > header_index + 1 && (list_lines[insert_index - 1] ?? "").trim() === "") {
                    insert_index -= 1;
                }
                list_lines.splice(insert_index, 0, line);
                continue;
            }
            const value_text = (list_lines[entry_index] ?? "").slice((list_lines[entry_index] ?? "").indexOf("=") + 1).trim();
            const delimiter = Manifest._LIST_MULTILINE_DELIMITERS.find((candidate) => value_text.startsWith(candidate));
            let last_index = entry_index;
            if (delimiter !== undefined && !value_text.slice(delimiter.length).includes(delimiter)) {
                while (last_index + 1 < end_index && !(list_lines[last_index + 1] ?? "").includes(delimiter)) {
                    last_index += 1;
                }
                last_index = Math.min(last_index + 1, end_index - 1);
            }
            list_lines.splice(entry_index, last_index - entry_index + 1, line);
        }
        return list_lines.join("\n");
    }

    private static _section_end(options: { list_lines: string[]; header_index: number }): number {
        for (let line_index = options.header_index + 1; line_index < options.list_lines.length; line_index += 1) {
            if (Manifest._PATTERN_TABLE_HEADER.test(options.list_lines[line_index] ?? "")) {
                return line_index;
            }
        }
        return options.list_lines.length;
    }

    private static _entry_index(options: {
        list_lines: string[];
        header_index: number;
        end_index: number;
        name: string;
    }): number {
        const list_keys = [options.name, JSON.stringify(options.name), `'${options.name}'`];
        for (let line_index = options.header_index + 1; line_index < options.end_index; line_index += 1) {
            const text_line = (options.list_lines[line_index] ?? "").trim();
            const equals_index = text_line.indexOf("=");
            if (equals_index > 0 && list_keys.includes(text_line.slice(0, equals_index).trim())) {
                return line_index;
            }
        }
        return -1;
    }

    private static _table(options: { value: unknown; key: string; origin: string }): Record<string, unknown> {
        if (
            typeof options.value !== "object"
            || options.value === null
            || Array.isArray(options.value)
            || options.value instanceof Date
        ) {
            throw new ManifestError(`${options.origin}: [${options.key}] must be a table`);
        }
        return options.value as Record<string, unknown>;
    }

    private static _optional_string(options: {
        table: Record<string, unknown>;
        key: string;
        origin: string;
    }): string | undefined {
        const value = options.table[options.key];
        if (value === undefined) {
            return undefined;
        }
        if (typeof value !== "string") {
            throw new ManifestError(`${options.origin}: ${options.key} must be a string`);
        }
        return value;
    }

    private static _dependencies(options: { value: unknown; origin: string }): Map<string, DependencySpec> {
        const map_dependencies = new Map<string, DependencySpec>();
        if (options.value === undefined) {
            return map_dependencies;
        }
        const table = Manifest._table({ value: options.value, key: "dependencies", origin: options.origin });
        for (const [dependency_name, spec_value] of Object.entries(table)) {
            const label = `dependencies.${dependency_name}`;
            if (!Manifest.is_valid_name(dependency_name)) {
                throw new ManifestError(`${options.origin}: ${label} is not a valid cookbook name`);
            }
            const spec = Manifest._table({ value: spec_value, key: label, origin: options.origin });
            const git = Manifest._optional_string({ table: spec, key: "git", origin: options.origin });
            const dependency_path = Manifest._optional_string({ table: spec, key: "path", origin: options.origin });
            if ((git === undefined) === (dependency_path === undefined)) {
                throw new ManifestError(`${options.origin}: ${label} needs exactly one of git or path`);
            }
            if (git !== undefined) {
                map_dependencies.set(dependency_name, {
                    kind: "git",
                    git,
                    ref: Manifest._optional_string({ table: spec, key: "ref", origin: options.origin }),
                });
            } else if (dependency_path !== undefined) {
                map_dependencies.set(dependency_name, {
                    kind: "path",
                    path: dependency_path,
                });
            }
        }
        return map_dependencies;
    }
}
