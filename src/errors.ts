/**
 * The failure every command reports: a stable code for tools and a message for a person.
 */
export class CookbooksError extends Error {
    /** A short machine-readable kind, printed as `error.code` under `--json`. */
    readonly code: string;

    /**
     * @param message - what went wrong, for a person
     * @param options - the error code and, when wrapping, the cause
     */
    constructor(message: string, options: { code: string; cause?: unknown }) {
        super(message, { cause: options.cause });
        this.name = new.target.name;
        this.code = options.code;
    }
}

/** The command line was not understood. */
export class UsageError extends CookbooksError {
    /** @param message - what was wrong with the command line */
    constructor(message: string) {
        super(message, { code: "usage" });
    }
}

/** A source string named nothing that can be fetched. */
export class SourceError extends CookbooksError {
    /**
     * @param message - why the source was refused
     * @param cause - the underlying failure, if any
     */
    constructor(message: string, cause?: unknown) {
        super(message, { code: "source", cause });
    }
}

/** A cookbook.toml is missing or breaks the contract. */
export class ManifestError extends CookbooksError {
    /**
     * @param message - what is wrong with the manifest
     * @param cause - the underlying failure, if any
     */
    constructor(message: string, cause?: unknown) {
        super(message, { code: "manifest", cause });
    }
}

/** A git command failed. */
export class GitError extends CookbooksError {
    /**
     * @param message - the failed command and git's own words
     * @param cause - the underlying failure, if any
     */
    constructor(message: string, cause?: unknown) {
        super(message, { code: "git", cause });
    }
}

/** `npx skills` failed to add or remove a skill. */
export class SkillsError extends CookbooksError {
    /**
     * @param message - the failed invocation
     * @param cause - the underlying failure, if any
     */
    constructor(message: string, cause?: unknown) {
        super(message, { code: "skills", cause });
    }
}

/** The named cookbook or skill is not installed or not declared. */
export class NotFoundError extends CookbooksError {
    /** @param message - what was looked for and where */
    constructor(message: string) {
        super(message, { code: "not_found" });
    }
}

/** The request clashes with what is already installed or written. */
export class ConflictError extends CookbooksError {
    /** @param message - what it clashes with */
    constructor(message: string) {
        super(message, { code: "conflict" });
    }
}

/** No GitHub sign-in was found, or GitHub refused the one found. */
export class AuthError extends CookbooksError {
    /** @param message - what was tried and how to sign in */
    constructor(message: string) {
        super(message, { code: "auth" });
    }
}

/** The GitHub API refused a request or answered something unusable. */
export class GitHubError extends CookbooksError {
    /** The HTTP status GitHub answered, undefined when it could not be reached. */
    readonly status: number | undefined;

    /**
     * @param message - the request and GitHub's own words
     * @param options - the HTTP status and, when wrapping, the cause
     */
    constructor(message: string, options: { status: number | undefined; cause?: unknown }) {
        super(message, { code: "github", cause: options.cause });
        this.status = options.status;
    }
}
