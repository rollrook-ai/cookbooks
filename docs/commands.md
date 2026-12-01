# Commands

Every command takes `--json`: it then prints one JSON object on standard output and nothing else there, with `"ok"` and `"command"` first. Progress lines, and everything `npx skills` and git print, go to standard error. A failure under `--json` is

```json
{ "ok": false, "command": "add", "error": { "code": "usage", "message": "usage: cookbooks add <source>" } }
```

with exit code 1. The codes are `usage`, `source`, `manifest`, `git`, `skills`, `lock`, `not_found`, `conflict`, `process`, `auth` (no GitHub sign-in, or one GitHub refused) and `github` (any other refusal from GitHub's API).

## add

    cookbooks add <source>[@ref] [-g] [-y] [--link] [--force] [--json]        (alias: a)

| Source | Means |
|---|---|
| `owner/repo` | `https://github.com/owner/repo.git`, default branch |
| `owner/repo/sub/folder` | the cookbook in `sub/folder` of that repository |
| `https://github.com/owner/repo/tree/<ref>/<folder>` | the same, with the ref |
| `https://…`, `ssh://…`, `git@host:owner/repo.git` | any git URL |
| `./dir`, `/abs/dir`, `~/dir` | a directory on this machine, copied as it is, or linked with `--link` |

`@ref` is a tag, branch or commit; without it the default branch is followed. An existing directory always wins over the other readings, so a folder named `owner/repo` in the current directory is a local source. `COOKBOOKS_GITHUB_BASE` points `owner/repo` at another host (a mirror, or a directory of bare repositories in tests).

A repository root (`owner/repo`, a git URL) is installed as the git repository itself, at the ref: a branch tracking origin, a tag or commit detached. A folder inside a repository is installed as a copy without `.git`, and so is a local directory. `--link` installs a local directory as a symbolic link to it instead, for authoring a checkout in place; it refuses any other source with `usage`. A local directory that already is its own install directory, as RollRook makes a new cookbook in `~/.cookbooks/<name>`, is registered where it is as `authored`: nothing is copied or linked, and removing it never deletes it. The lock records which as `install`; see [installing.md](installing.md#fetching).

The skills installed are the skill folders the cookbook's modules declare with `Skill("./path")`, as the `runa-cc` on PATH lists them; without runa-cc the cookbook is installed with no skills and a `warning:` line (see [installing.md](installing.md#skills)).

`-g` installs into `~/.cookbooks` and the global lock instead of `./.cookbooks` and `./cookbooks-lock.json`. `-y` is accepted as `npx skills` accepts it; cookbooks never prompts. Adding over an installed repository that holds uncommitted changes, untracked files or unpushed commits is refused with `conflict`; `--force` replaces it anyway.

```json
{
  "ok": true,
  "command": "add",
  "scope": "project",
  "cookbook": {
    "name": "gwatch-cuda-auto-optimization",
    "version": "0.1.0",
    "description": "Optimize a GPU kernel with G-Watch within a time budget.",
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
      {
        "name": "gwatch-cuda-pc-sampling",
        "installed_name": "gwatch-cuda-pc-sampling",
        "folder": "skills/G-Watch/skills/gwatch-cuda-pc-sampling",
        "commit": "c95acda44f954658891ae7b0454f72ac22739179",
        "tree": "4831184fb757fc1d9083fe46ebaa45b479e2e9c3"
      }
    ],
    "installed_at": "2026-11-29T16:42:34.512Z",
    "updated_at": "2026-11-29T16:42:34.512Z",
    "status": "installed",
    "skills_installed": ["gwatch-cuda-pc-sampling"]
  },
  "dependencies": [],
  "skills_installed": ["gwatch-cuda-pc-sampling"]
}
```

`cookbook` is the lock entry (see [installing.md](installing.md#the-lock-file)) with `status` and the skills this run installed. `dependencies` lists every other cookbook the run touched, each with a `status`: `installed`, `updated` (reinstalled from a different source) or `kept` (already installed from the same source and ref). `skills_installed` is every skill installed across them.

## list

    cookbooks list [-g | -p] [--json]                       (alias: ls)

Both scopes by default, project first; `-g` or `-p` shows one. `--json` gives `{"ok": true, "command": "list", "cookbooks": [<lock entry>, …]}`, each entry as under `add` without `status`, plus `dirty`: for a `repository`, whether its tracked files differ from HEAD (`git status --porcelain --untracked-files=no` is not empty); `null` for a copy, a link, or a repository whose directory is gone.

```
Project cookbooks
  gwatch-cuda-auto-optimization 0.1.0  rollrook-ai/gwatch-cookbook@v0.1.0  2b8a34b  repository, uncommitted changes
  runa-authoring 0.1.0  https://github.com/rollrook-ai/runa-authoring@v0.1.0  91c0d2e  repository  (dependency of gwatch-cuda-auto-optimization)
  my-book 0.1.0  /work/my-book  no commit  link to /work/my-book
```

## remove

    cookbooks remove <name...> [-g] [--force] [--json]      (alias: rm)

Removes the cookbook's directory and lock entry, then every dependency that was installed only for it and that nothing else still needs, then the skills only those cookbooks brought, through `npx -y skills remove <names…> --yes [--global]`. A skill another installed cookbook of the same scope also brings stays. A linked cookbook loses only its link, never the directory it points at. Refused with `conflict` unless `--force` is given: a cookbook another one depends on, and a repository among those removed that holds uncommitted changes, untracked files or commits on no remote branch or tag, since removing it would lose them.

```json
{
  "ok": true,
  "command": "remove",
  "scope": "project",
  "removed": [{ "name": "app", "scope": "project", "path": "/work/app/.cookbooks/app" }],
  "skills_removed": ["app-skill"]
}
```

## update

    cookbooks update [name[@ref]] [-g | -p] [--force] [--json]        (alias: upgrade)

Without a name, every cookbook of both scopes (or of the one `-g`/`-p` names). Each moves to the newest commit of its recorded ref, or of `@ref`, which then becomes the recorded ref:

- a `repository` is fetched and moved in place: a branch fast-forwarded (unpushed local commits stay), a tag or commit checked out detached, the submodules updated. While it has tracked changes the update is refused with `conflict`, naming the files, and so is a branch that has diverged from origin; `--force` discards the changes and resets the branch.
- a `copy` is cloned or copied again and its directory replaced.
- a `link` is left as it is; only its skills are synced.

When the commit is the one installed it is `unchanged`; otherwise it is `updated`, and each skill is reinstalled only if its folder's tree changed (see [installing.md](installing.md#skills)). Skills the new version no longer declares are removed. A local source, copied or linked, has all its skills reinstalled. New dependencies are installed; dependencies the new version dropped are removed when nothing else needs them.

```json
{
  "ok": true,
  "command": "update",
  "updates": [
    {
      "name": "gwatch-cuda-auto-optimization",
      "scope": "project",
      "status": "updated",
      "install": "repository",
      "ref": "main",
      "from": "2b8a34b4536013e9d2476a68e41af450d7b20f91",
      "to": "7d01c3e5d2a1f1b8b5c0f6f25c7e0f7a3b9a4c11",
      "skills_installed": ["gwatch-cuda-pc-sampling"],
      "skills_removed": []
    }
  ]
}
```

## info

    cookbooks info <name> [-g | -p] [--json]

Looks in the project, then the global scope. `--json` gives the lock entry under `cookbook`, with `dirty` (as under `list`), `entry` (from its cookbook.toml), `dependencies` (the names it declares) and `is_present` (whether its directory still holds a cookbook.toml).

## init

    cookbooks init [dir] [--name <name>] [--description <text>] [--json]
    cookbooks init <dir> --template <template> [--name <name>] [--description <text>] [--json]

Without `--template`, writes `cookbook.toml`, `main.runa` (a task `def main() -> None:` and `Start(main)`), `skills/.gitkeep` and `README.md` into `dir` (default: the current directory), creating it. The name defaults to the directory's name, lowercased with other characters turned to `-`. A directory that already has a cookbook.toml is refused; other files already there are left alone. It does not run `git init`; `skill add` needs one.

```json
{ "ok": true, "command": "init", "name": "my-book", "dir": "/work/my-book", "files": ["cookbook.toml", "main.runa", "skills/.gitkeep", "README.md"] }
```

With `--template`, makes the cookbook from another one, in a new git repository. The template is a built-in name (see `templates`), or a source as `add` reads one: `owner/repo[@ref]`, `owner/repo/sub/folder`, a git URL or a directory on this machine. A template is just a cookbook:

- its files are copied: what git tracks or would track for a repository or a work tree (ignored files left out), everything but `.git` and `.cookbooks` for a plain directory;
- `cookbook.toml` keeps everything but `[cookbook]`'s name, version and description, which become the new name, `0.1.0` and `--description` (empty when not given), and `README.md` is written afresh;
- each git submodule it pins, a skill repository under `skills/`, is pinned in the new repository at the same commit, with the same url (a relative one made whole against the template's) and checked out;
- the result is committed once on `main`, with no remote, ready for `publish`.

`dir` must be absent or empty; anything in it is refused with `conflict`. A template with no `cookbook.toml` is refused with `manifest`, and a failed init leaves no directory behind.

```json
{
  "ok": true,
  "command": "init",
  "name": "tidy-issues",
  "dir": "/work/tidy-issues",
  "description": "Triage a repository's open issues.",
  "files": [".gitmodules", "README.md", "build.runa", "cookbook.toml", "main.runa", "research.runa", "verify.runa"],
  "template": { "name": "bye-world", "source": "rollrook-ai/bye-world", "commit": "14d5f0b3ca371c58e01056682be5531f043cb913" },
  "submodules": [{ "path": "skills/skills", "url": "https://github.com/anthropics/skills.git", "commit": "e4bb5d960d87126ff3b3a8af1a104b7db67560ba" }],
  "branch": "main",
  "commit": "923856de590411044ea841a61cb8474b82f36f5b"
}
```

`template.name` is null for a template named by its source, `template.commit` null for one that is not a git repository.

## templates

    cookbooks templates [--json]

The templates that come with cookbooks: `minimal`, what `init` writes, and `bye-world` ([rollrook-ai/bye-world](https://github.com/rollrook-ai/bye-world)), a whole cookbook using most of Runa with two skills pinned as a submodule.

```json
{ "ok": true, "command": "templates", "templates": [
  { "name": "minimal", "title": "Minimal", "description": "One task, main, and an empty skills folder, ready for the first step.", "source": null },
  { "name": "bye-world", "title": "bye-world", "description": "A whole cookbook to start from: …", "source": "rollrook-ai/bye-world" }
] }
```

## owners

    cookbooks owners [--json]

Who a cookbook can be published under: the signed-in GitHub user first, then the organizations the token can see, by login (a token that may not read organizations gives the user alone). See [GitHub sign-in](#github-sign-in) for where the token comes from.

```json
{
  "ok": true,
  "command": "owners",
  "auth": { "source": "roost", "login": "alice" },
  "owners": [
    { "login": "alice", "kind": "user", "name": "Alice", "avatar_url": "https://avatars.githubusercontent.com/u/1" },
    { "login": "rollrook-ai", "kind": "org", "name": null, "avatar_url": "https://avatars.githubusercontent.com/u/2" }
  ]
}
```

## publish

    cookbooks publish [dir] [--owner <login>] [--repo <name>] [--private] [--force] [--json]

Publishes the cookbook in `dir` (default: the current directory), a git repository with a commit on a branch, to GitHub:

1. finds `<owner>/<repo>`, the owner the signed-in user unless `--owner` names one of their organizations, the repository's name the cookbook's unless `--repo` says otherwise; when it does not exist, makes it empty, with the cookbook's description, public unless `--private`;
2. adds `origin` pointing at it, or leaves an origin that already names it (over https or ssh); an origin naming another repository is refused with `conflict` unless `--force`, which points it here;
3. pushes the branch checked out and sets it to track origin. Uncommitted changes stay behind, and `dirty` says so.

```json
{
  "ok": true,
  "command": "publish",
  "dir": "/work/tidy-issues",
  "auth": { "source": "roost", "login": "alice" },
  "repository": {
    "owner": "rollrook-ai",
    "name": "tidy-issues",
    "full_name": "rollrook-ai/tidy-issues",
    "html_url": "https://github.com/rollrook-ai/tidy-issues",
    "clone_url": "https://github.com/rollrook-ai/tidy-issues.git",
    "private": true,
    "created": true
  },
  "origin_set": true,
  "branch": "main",
  "commit": "923856de590411044ea841a61cb8474b82f36f5b",
  "dirty": false
}
```

### GitHub sign-in

`owners` and `publish` act with the first GitHub token they find:

| `auth.source` | From |
|---|---|
| `env` | `COOKBOOKS_GITHUB_TOKEN`, else `GH_TOKEN`, else `GITHUB_TOKEN` (RollRook passes the token the user gave roost this way) |
| `roost` | the roost this machine's rook is connected to (`$XDG_CONFIG_HOME/rook/connect.json`, `~/.config` by default): the token registered there for github.com, which roost hands only to a token allowed it, as the user's own rather than a machine's |
| `gh` | `gh auth token`, when the GitHub CLI is installed and signed in |

With none, both fail with `auth` and say how to sign in; a token GitHub refuses fails with `auth` too. The token is never printed: the API gets it in a header, and git gets it from its environment through a credential helper set on its command line, so it shows in no process listing either. It needs the right to make repositories (a classic token's `repo` scope, or a fine-grained token's Administration and Contents write) and, to list organizations, `read:org`. `COOKBOOKS_GITHUB_API` points both commands at another API, for GitHub Enterprise or a test's own.

## skill add, skill remove

    cookbooks skill add <owner/repo | git url>[@ref] [--path <folder>] [--dir <cookbook>] [--json]
    cookbooks skill remove <skills/repo | repo> [--dir <cookbook>] [--json]       (alias: skill rm)

Work on the cookbook in `--dir` (default: the current directory), which must be inside a git work tree.

`skill add` runs `git submodule add <url> skills/<repo>`, checks out `@ref` in it and stages it. It does not touch cookbook.toml: it reports the skill's folder, `skills/<repo>/<folder>` from the cookbook root, and its name (the SKILL.md's `name`, else the folder's), and the line a module at the cookbook's root declares it with, such as `gwatch_cuda_pc_sampling = Skill("./skills/G-Watch/skills/gwatch-cuda-pc-sampling")`, a global that an f-string names to the agent as `{gwatch_cuda_pc_sampling}`; a module elsewhere writes the path from its own folder. The folder is `--path`, else the subpath of an `owner/repo/sub/folder` source, else the repository root; it must hold a SKILL.md. When `skills/<repo>` is already a submodule (a second skill from the same repository) it is reused; with `@ref` it is moved to that ref, which moves the other skills from it too. On a failure a submodule added by this run is taken out again.

`skill remove` deinitialises and removes the submodule `skills/<repo>`, including its `.git/modules` copy, and every skill in it. It is refused with `conflict` while `runa-cc outline` lists a skill folder inside it that a module still declares: remove those `Skill` declarations first. When runa-cc is not on PATH it removes the submodule unchecked and says so in `warnings`. Anything that is not a submodule directly under `skills/` is `not_found` or `usage`.

```json
{ "ok": true, "command": "skill add", "skill": { "name": "gwatch-cuda-pc-sampling", "folder": "skills/G-Watch/skills/gwatch-cuda-pc-sampling", "submodule": "skills/G-Watch", "url": "https://github.com/rollrook-ai/G-Watch.git", "ref": "v1.0", "commit": "c95acda44f954658891ae7b0454f72ac22739179" } }
{ "ok": true, "command": "skill remove", "skill": { "submodule": "skills/G-Watch" }, "warnings": [] }
```

## check

    cookbooks check [dir] [--json]

Reads the cookbook.toml and checks what cookbooks owns: the entry exists and every dependency is installed in `<dir>/.cookbooks` or `~/.cookbooks` (a warning when not). Then it runs `runa-cc check --format json <dir>` with the `runa-cc` on PATH, which checks the skill folders the modules declare.

| Exit | `status` | Means |
|---|---|---|
| 0 | `ok` | the manifest is sound and runa-cc refused nothing |
| 1 | `refused` | a manifest error, or runa-cc refused the program |
| 2 | `unavailable` | the manifest is sound, but no checker could compile it: runa-cc is not on PATH, or it does not read a cookbook directory yet |

```json
{
  "ok": false,
  "command": "check",
  "status": "unavailable",
  "dir": "/work/my-book",
  "cookbook": { "name": "my-book", "version": "0.1.0", "entry": "main.runa" },
  "manifest_problems": [],
  "compiler": {
    "status": "unavailable",
    "checker": "/usr/local/bin/runa-cc",
    "reason": "this runa-cc cannot check a cookbook directory yet (runa-cc: cannot read /work/my-book: Is a directory (os error 21))"
  }
}
```

With a verdict, `compiler` is `{"status": "ok" | "refused", "checker", "diagnostics": [{"code", "severity", "message", "file", "line", "column"}]}`.
