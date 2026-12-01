# How installs work

A cookbook is a directory with a `cookbook.toml` at its root; the contract is runa-cc's [docs/modules.md](https://github.com/rollrook-ai/runa-cc/blob/main/docs/modules.md). cookbooks reads `[cookbook]` (name, version, description, entry) and `[dependencies]`, and warns about keys it does not know. A `[skills]` table is refused: a cookbook's skills are the folders its modules declare with `Skill("./path")`, not a list in the manifest.

## Scopes

| Scope | Cookbooks | Lock file | `npx skills` runs |
|---|---|---|---|
| project (default) | `./.cookbooks/<name>` | `./cookbooks-lock.json` | in the current directory, project scope |
| global (`-g`) | `~/.cookbooks/<name>` | `~/.cookbooks/cookbooks-lock.json` | in the home directory, with `--global` |

These are the directories runa-cc looks in for a dependency it was not handed with `--dep`: `.cookbooks/<name>` under the cookbook, then `~/.cookbooks/<name>`.

## Fetching

A cookbook lands in `.cookbooks/<name>` in one of three ways, which the lock records as `install`. The name is always `cookbook.name` from the manifest, never the repository's.

| `install` | Source | `.cookbooks/<name>` is |
|---|---|---|
| `repository` | `owner/repo`, a git URL, a `{ git = … }` dependency | the git repository itself, with its `.git` and origin |
| `copy` | a folder inside a repository (`owner/repo/sub/folder`, a path dependency in a repository); a local directory | a copy of the folder without any `.git` |
| `link` | a local directory added with `--link` | a symbolic link to that directory |
| `authored` | a cookbook the user made right in its install directory, added from there | the directory itself, registered where it is; `update` re-syncs its skills and `remove` only forgets it, never deleting the user's work |

**repository.** The repository is cloned into a staging directory under `.cookbooks`, then moved into place. With a ref, a branch is checked out as that branch tracking `origin/<branch>`; a tag or commit is checked out detached. Without one the clone stays on the default branch, tracking origin. Every submodule is then brought in at its pinned commit with `git submodule update --init --recursive --recommend-shallow`, so a submodule whose `.gitmodules` entry says `shallow = true` is cloned with depth 1. The install is an ordinary clone: edit it, commit and push from it, and `update` moves it in place rather than replacing it (see below).

**copy.** A git source is cloned into a temporary directory the same way, and the cookbook's folder is copied out of it without `.git`. A subpath cannot be a repository of its own, so this is how a cookbook inside a monorepo installs. A local directory is copied as it is; its commit is recorded when it is inside a git work tree.

**link.** `add <dir> --link` makes `.cookbooks/<name>` a symbolic link to the directory, for authoring a checkout in place: runa-cc and the skills see every edit at once. A path dependency of a linked cookbook is linked too.

Replacing an install (adding a cookbook again, or a dependency installed from another source) deletes the old directory first; a `repository` holding uncommitted changes, untracked files or commits on no remote branch or tag is refused with `conflict` unless `--force` is given. A link is replaced by removing the link only.

## Updating

`update` treats each kind differently:

- **repository**: refused with `conflict`, naming the files, while `git status --porcelain --untracked-files=no` shows tracked changes (submodules moved or modified included); untracked files are left alone. Otherwise origin is fetched with its tags and the clone moved to the newest commit of the recorded ref, or of `@ref`. A branch is fast-forwarded, so commits not yet pushed stay; a branch that has diverged from origin is refused. A tag or commit is checked out detached. Then the submodules are updated as at install. `--force` discards the changes, resets a diverged branch to origin and leaves commits on a detached HEAD behind.
- **copy**: cloned or copied again and the directory replaced, as at install.
- **link**: the files are not touched; the manifest is read again and the skills reinstalled.

In every case the skills are then synced as below, and new and dropped dependencies handled as at install.

git runs with `GIT_TERMINAL_PROMPT=0` and the user's own configuration and credentials; cookbooks never writes git configuration.

## Dependencies

Each `[dependencies]` entry is installed beside the cookbook, in the same scope, before the cookbook's own skills, by the same rules as `add`:

- `{ git = "…", ref = "…" }` is cloned like an `add` source and installed as a `repository`; `git` may be any git URL, `owner/repo`, or a path to a repository.
- `{ path = "../x" }` is read against the cookbook's own source: for a local cookbook, a directory beside it on disk (copied, or linked when the cookbook is linked); for a cookbook from git, a folder of the same repository at the same ref, installed as a `copy`, so a monorepo of cookbooks installs from one URL.

The dependency's `cookbook.name` must equal its key, since that key is the directory runa-cc looks for. A dependency already installed from the same URL, folder and ref is kept and only records the new dependent in `required_by`. One installed from somewhere else is refused with `conflict` when the user added it or another cookbook needs it; otherwise it is replaced. Cycles are allowed: a cookbook met again within one install is not fetched twice.

## Skills

A cookbook's skills are the skill folders its own modules declare, each as a global `name = Skill("./path")`, as `runa-cc outline <dir>` lists them in the top-level `skills` of its outline version 4 (each once, in the order first declared; a dependency's skills are that dependency's own). Where a skill comes from and at which commit is git's: usually a submodule under `skills/`, pinned by `.gitmodules` and the cookbook's tree. cookbooks runs the `runa-cc` on PATH for every cookbook it installs or updates, dependencies included. Each folder must hold a SKILL.md, else the install is refused (is its submodule checked out?). It is installed from the cookbook's directory under `.cookbooks` with

    npx -y skills add <absolute folder> --agent claude-code --agent codex --yes [--global]

`--agent claude-code --agent codex` picks the two agents (Claude Code links `.claude/skills/<name>`, Codex reads `.agents/skills/<name>`), `--yes` keeps it from prompting, and `--global` matches the cookbook's scope. `npx skills` copies the folder into its own store, so a later update of the cookbook does not change an installed skill until it is reinstalled. The skill is installed under its SKILL.md `name`, which the lock keeps as `installed_name` for removal.

For a git source (`repository`, or a `copy` from git) the lock records, per skill, `commit` (the commit of the repository holding the folder: the submodule's pin when the folder is in a submodule) and `tree` (the folder's tree hash at that commit). `update` reinstalls a skill only when its `tree` changed, so moving a submodule to a commit that leaves the folder untouched installs nothing. Skills of local sources, linked ones included, have neither and are reinstalled on every update, so edits to a linked skill reach the agents with `cookbooks update <name>`.

When runa-cc is not on PATH, writes an outline version other than 4 or refuses the cookbook, the cookbook is still installed or updated, but its skills are left as they were (none on a first install), and a `warning:` line says why. Run `cookbooks update <name>` once runa-cc is there to install them.

Removal goes through `npx -y skills remove <names…> --yes [--global]`, which unlinks the skill from every agent. A skill is removed only when no other cookbook left in the scope brings one of the same name.

## The lock file

```json
{
  "version": 1,
  "cookbooks": {
    "<name>": {
      "name": "gwatch-cuda-auto-optimization",
      "version": "0.1.0",
      "description": "…",
      "source": "rollrook-ai/gwatch-cookbook",
      "source_type": "github",
      "install": "repository",
      "url": "https://github.com/rollrook-ai/gwatch-cookbook.git",
      "subpath": null,
      "ref": "v0.1.0",
      "commit": "2b8a34b4536013e9d2476a68e41af450d7b20f91",
      "path": "/work/app/.cookbooks/gwatch-cuda-auto-optimization",
      "scope": "project",
      "direct": true,
      "required_by": [],
      "skills": [
        { "name": "…", "installed_name": "…", "folder": "skills/…", "commit": "…", "tree": "…" }
      ],
      "installed_at": "2026-11-29T16:42:34.512Z",
      "updated_at": "2026-11-29T16:42:34.512Z"
    }
  }
}
```

| Field | Is |
|---|---|
| `source` | the source as typed, without `@ref`; for a path dependency inside a repository, `<url>#<folder>` |
| `source_type` | `github`, `git` or `local` |
| `install` | `repository`, `copy` or `link` (see [Fetching](#fetching)); an entry without it, written by an older version, is a `copy` |
| `url` | the clone URL, or the absolute directory of a local source |
| `subpath` | the folder in the repository holding cookbook.toml, `null` for the root |
| `ref` | the ref asked for, `null` for the default branch |
| `commit` | the commit installed, or for a `repository` its HEAD after the last install or update, local commits included; `null` for a local source outside git |
| `path` | the absolute install directory |
| `direct` | whether the user added it, rather than only as a dependency |
| `required_by` | the installed cookbooks that declare it as a dependency |
| `skills[].name` | the skill's name as runa-cc gives it: its SKILL.md `name`, else its folder's |
| `skills[].installed_name` | the name `npx skills` installed it under |

Entries are sorted by name and the file is rewritten after every change, so an interrupted run leaves what it had finished recorded. Readers should ignore fields they do not know.
