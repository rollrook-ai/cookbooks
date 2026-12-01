import fs from "node:fs";
import path from "node:path";
import { CookbooksError } from "./errors.js";
import type { ScopeKind } from "./scope.js";
import type { SourceType } from "./source.js";

/**
 * How a cookbook sits in its install directory: the git repository itself, a copy of its folder
 * without git, a symbolic link to a directory on this machine, or a cookbook the user writes that was
 * made right there, which is registered where it is and never replaced, moved or deleted.
 */
export type InstallKind = "repository" | "copy" | "link" | "authored";

/** A skill a cookbook installed, as the lock records it. */
export interface LockedSkill {
    /** The skill's name as runa-cc gives it: its SKILL.md `name`, else its folder's. */
    name: string;
    /** The name `npx skills` installed it under, from its SKILL.md. */
    installed_name: string;
    /** Its folder, a path from the cookbook root. */
    folder: string;
    /** The commit of the repository holding the folder (its submodule's pin), undefined outside git. */
    commit: string | undefined;
    /** The folder's tree hash at that commit, which changes only when its content does. */
    tree: string | undefined;
}

/** One installed cookbook, as the lock records it. */
export interface LockEntry {
    /** `cookbook.name`, also its directory under `.cookbooks`. */
    name: string;
    /** `cookbook.version`. */
    version: string;
    /** `cookbook.description`. */
    description: string;
    /** The source as typed, or as a dependency named it. */
    source: string;
    /** How it was fetched. */
    source_type: SourceType;
    /** How it sits in its install directory. */
    install: InstallKind;
    /** The clone url, or the absolute directory of a local source. */
    url: string;
    /** The folder inside the repository holding cookbook.toml, undefined for the root. */
    subpath: string | undefined;
    /** The ref asked for, undefined for the default branch. */
    ref: string | undefined;
    /** The commit installed, undefined for a local source outside git. */
    commit: string | undefined;
    /** The absolute directory it is installed in. */
    path: string;
    /** The scope it is installed in. */
    scope: ScopeKind;
    /** Whether the user added it, rather than only as another cookbook's dependency. */
    is_direct: boolean;
    /** The installed cookbooks that depend on it. */
    list_required_by: string[];
    /** The skills it brought. */
    list_skills: LockedSkill[];
    /** When it was first installed, ISO 8601. */
    installed_at: string;
    /** When it was last installed or updated, ISO 8601. */
    updated_at: string;
}

/** A lock file whose content is not what this version writes. */
export class LockFormatError extends CookbooksError {
    /**
     * @param file - the lock file
     * @param cause - the underlying failure, if any
     */
    constructor(file: string, cause?: unknown) {
        super(`${file} is not a cookbooks lock file`, { code: "lock", cause });
    }
}

/** `cookbooks-lock.json`: what one scope has installed, by name. */
export class LockFile {
    /** The format version written to the file. */
    static readonly LOCK_VERSION = 1;
    /** The install kind of an entry written before the lock recorded one: every such install was a copy. */
    static readonly INSTALL_DEFAULT: InstallKind = "copy";

    /** The file this lock reads and writes. */
    readonly file: string;
    /** Every installed cookbook, by name. */
    readonly map_entries: Map<string, LockEntry>;

    private constructor(options: { file: string; map_entries: Map<string, LockEntry> }) {
        this.file = options.file;
        this.map_entries = options.map_entries;
    }

    /**
     * Read a lock file, or start an empty one when it does not exist.
     *
     * @param file - the lock file's path
     * @returns the lock
     * @throws LockFormatError when the file holds something else
     */
    static read(file: string): LockFile {
        const map_entries = new Map<string, LockEntry>();
        if (!fs.existsSync(file)) {
            return new LockFile({ file, map_entries });
        }
        let document: unknown = undefined;
        try {
            document = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                throw new LockFormatError(file, err);
            }
            throw err;
        }
        if (
            typeof document !== "object"
            || document === null
            || !("cookbooks" in document)
            || typeof document.cookbooks !== "object"
            || document.cookbooks === null
        ) {
            throw new LockFormatError(file);
        }
        for (const [name, value] of Object.entries(document.cookbooks)) {
            map_entries.set(name, LockFile._entry_from_wire({ value, file }));
        }
        return new LockFile({ file, map_entries });
    }

    /** Write the lock, entries sorted by name. */
    write(): void {
        const map_wire: Record<string, unknown> = {};
        for (const name of [...this.map_entries.keys()].sort()) {
            const entry = this.map_entries.get(name);
            if (entry !== undefined) {
                map_wire[name] = LockFile.entry_to_wire(entry);
            }
        }
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(
            this.file,
            `${JSON.stringify({ version: LockFile.LOCK_VERSION, cookbooks: map_wire }, null, 2)}\n`,
        );
    }

    /**
     * The JSON form of an entry, as the lock file and `--json` output write it.
     *
     * @param entry - the entry
     * @returns a plain object with snake_case keys and null for absent values
     */
    static entry_to_wire(entry: LockEntry): Record<string, unknown> {
        return {
            name: entry.name,
            version: entry.version,
            description: entry.description,
            source: entry.source,
            source_type: entry.source_type,
            install: entry.install,
            url: entry.url,
            subpath: entry.subpath ?? null,
            ref: entry.ref ?? null,
            commit: entry.commit ?? null,
            path: entry.path,
            scope: entry.scope,
            direct: entry.is_direct,
            required_by: [...entry.list_required_by].sort(),
            skills: entry.list_skills.map((skill) => ({
                name: skill.name,
                installed_name: skill.installed_name,
                folder: skill.folder,
                commit: skill.commit ?? null,
                tree: skill.tree ?? null,
            })),
            installed_at: entry.installed_at,
            updated_at: entry.updated_at,
        };
    }

    private static _entry_from_wire(options: { value: unknown; file: string }): LockEntry {
        if (typeof options.value !== "object" || options.value === null) {
            throw new LockFormatError(options.file);
        }
        const map_record = options.value as Record<string, unknown>;
        const text = (key: string): string => {
            const field = map_record[key];
            if (typeof field !== "string") {
                throw new LockFormatError(options.file);
            }
            return field;
        };
        const optional_text = (key: string): string | undefined => {
            const field = map_record[key];
            return typeof field === "string" ? field : undefined;
        };
        const list_required_by = Array.isArray(map_record["required_by"])
            ? map_record["required_by"].filter((item): item is string => typeof item === "string")
            : [];
        const list_skill_values = Array.isArray(map_record["skills"]) ? map_record["skills"] : [];
        const source_type = text("source_type");
        const scope = text("scope");
        const install = optional_text("install") ?? LockFile.INSTALL_DEFAULT;
        if (
            (source_type !== "github" && source_type !== "git" && source_type !== "local")
            || (scope !== "project" && scope !== "global")
            || (install !== "repository" && install !== "copy" && install !== "link" && install !== "authored")
        ) {
            throw new LockFormatError(options.file);
        }
        return {
            name: text("name"),
            version: text("version"),
            description: optional_text("description") ?? "",
            source: text("source"),
            source_type,
            install,
            url: text("url"),
            subpath: optional_text("subpath"),
            ref: optional_text("ref"),
            commit: optional_text("commit"),
            path: text("path"),
            scope,
            is_direct: map_record["direct"] !== false,
            list_required_by,
            list_skills: list_skill_values.map((skill_value: unknown) => LockFile._skill_from_wire({
                value: skill_value,
                file: options.file,
            })),
            installed_at: text("installed_at"),
            updated_at: text("updated_at"),
        };
    }

    private static _skill_from_wire(options: { value: unknown; file: string }): LockedSkill {
        if (typeof options.value !== "object" || options.value === null) {
            throw new LockFormatError(options.file);
        }
        const map_record = options.value as Record<string, unknown>;
        const name = map_record["name"];
        const folder = map_record["folder"];
        if (typeof name !== "string" || typeof folder !== "string") {
            throw new LockFormatError(options.file);
        }
        const installed_name = map_record["installed_name"];
        const commit = map_record["commit"];
        const tree = map_record["tree"];
        return {
            name,
            installed_name: typeof installed_name === "string" ? installed_name : name,
            folder,
            commit: typeof commit === "string" ? commit : undefined,
            tree: typeof tree === "string" ? tree : undefined,
        };
    }
}
