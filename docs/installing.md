# How installs work

A cookbook is a directory with a `cookbook.toml` at its root; the contract is runa-cc's [docs/modules.md](https://github.com/rollrook-ai/runa-cc/blob/main/docs/modules.md). cookbooks reads `[cookbook]` (name, version, description, entry), `[dependencies]` and `[skills]`, and warns about keys it does not know.

## Scopes

| Scope | Cookbooks | Lock file | `npx skills` runs |
|---|---|---|---|
| project (default) | `./.cookbooks/<name>` | `./cookbooks-lock.json` | in the current directory, project scope |
| global (`-g`) | `~/.cookbooks/<name>` | `~/.cookbooks/cookbooks-lock.json` | in the home directory, with `--global` |

These are the directories runa-cc looks in for a dependency it was not handed with `--dep`: `.cookbooks/<name>` under the cookbook, then `~/.cookbooks/<name>`.

## Fetching

A git source is cloned into a temporary directory, the ref checked out (`git checkout <ref> --`) and every submodule brought in at its pinned commit (`git submodule update --init --recursive`). The cookbook's folder (the repository root, or the subpath) is then copied to `.cookbooks/<name>` without any `.git`, replacing what was there. The name is always `cookbook.name` from the manifest, never the repository's. A local source is copied the same way; its commit is recorded when it is inside a git work tree.

git runs with `GIT_TERMINAL_PROMPT=0` and the user's own configuration and credentials; cookbooks never writes git configuration.

## Dependencies

Each `[dependencies]` entry is installed beside the cookbook, in the same scope, before the cookbook's own skills:

- `{ git = "…", ref = "…" }` is cloned like an `add` source; `git` may be any git URL, `owner/repo`, or a path to a repository.
- `{ path = "../x" }` is read against the cookbook's own source: for a local cookbook, a directory beside it on disk; for a cookbook from git, a folder of the same repository at the same ref, so a monorepo of cookbooks installs from one URL.

The dependency's `cookbook.name` must equal its key, since that key is the directory runa-cc looks for. A dependency already installed from the same URL, folder and ref is kept and only records the new dependent in `required_by`. One installed from somewhere else is refused with `conflict` when the user added it or another cookbook needs it; otherwise it is replaced. Cycles are allowed: a cookbook met again within one install is not fetched twice.

## Skills

Each `[skills]` folder must hold a SKILL.md. It is installed from the copy under `.cookbooks` with

    npx -y skills add <absolute folder> --agent claude-code --agent codex --yes [--global]

`--agent claude-code --agent codex` picks the two agents (Claude Code links `.claude/skills/<name>`, Codex reads `.agents/skills/<name>`), `--yes` keeps it from prompting, and `--global` matches the cookbook's scope. `npx skills` copies the folder into its own store, so a later update of the cookbook does not change an installed skill until it is reinstalled. The skill is installed under its SKILL.md `name`, which the lock keeps as `installed_name` for removal.

For a git source the lock records, per skill, `commit` (the commit of the repository holding the folder: the submodule's pin when the folder is in a submodule) and `tree` (the folder's tree hash at that commit). `update` reinstalls a skill only when its `tree` changed, so moving a submodule to a commit that leaves the folder untouched installs nothing. Skills of local sources have neither and are reinstalled on every update.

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
| `url` | the clone URL, or the absolute directory of a local source |
| `subpath` | the folder in the repository holding cookbook.toml, `null` for the root |
| `ref` | the ref asked for, `null` for the default branch |
| `commit` | the commit installed; `null` for a local source outside git |
| `path` | the absolute install directory |
| `direct` | whether the user added it, rather than only as a dependency |
| `required_by` | the installed cookbooks that declare it as a dependency |
| `skills[].name` | the key under `[skills]` |
| `skills[].installed_name` | the name `npx skills` installed it under |

Entries are sorted by name and the file is rewritten after every change, so an interrupted run leaves what it had finished recorded. Readers should ignore fields they do not know.
