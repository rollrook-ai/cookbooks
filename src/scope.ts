import path from "node:path";

/** Where an install lands: the current project, or the user's home for every project. */
export type ScopeKind = "project" | "global";

/** The directories and lock file of one scope. */
export class Scope {
    /** The folder cookbooks are installed under, in the project or the home directory. */
    static readonly COOKBOOKS_DIR = ".cookbooks";
    /** The lock file's name. */
    static readonly LOCK_FILE = "cookbooks-lock.json";

    /** Which scope this is. */
    readonly kind: ScopeKind;
    /** The project directory, or the home directory for the global scope; `npx skills` runs here. */
    readonly root: string;

    /** @param options - the scope's kind and its root directory */
    constructor(options: { kind: ScopeKind; root: string }) {
        this.kind = options.kind;
        this.root = options.root;
    }

    /** Whether this is the global scope. */
    get is_global(): boolean {
        return this.kind === "global";
    }

    /** The directory every cookbook of this scope is installed under. */
    get cookbooks_dir(): string {
        return path.join(this.root, Scope.COOKBOOKS_DIR);
    }

    /** The lock file: beside the project's files, or inside `~/.cookbooks` for the global scope. */
    get lock_path(): string {
        return this.is_global
            ? path.join(this.cookbooks_dir, Scope.LOCK_FILE)
            : path.join(this.root, Scope.LOCK_FILE);
    }

    /**
     * The directory a cookbook of a name is installed in.
     *
     * @param name - the cookbook's name
     * @returns its install directory
     */
    install_dir(name: string): string {
        return path.join(this.cookbooks_dir, name);
    }
}
