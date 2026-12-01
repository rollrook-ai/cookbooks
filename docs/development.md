# Development

TypeScript in strict mode, ESM, Node 18.17 or later, one runtime dependency (smol-toml). It follows the house TypeScript conventions (humanize's typescript-coding-conventions.md): snake_case names, container prefixes, an options object for more than two parameters, TSDoc on every export.

    npm install
    npm run build        # src/ to dist/, bin dist/bin.js
    npm test             # src/ and test/ to build/, then node --test
    node dist/bin.js --help

## Modules

| Module | Owns |
|---|---|
| `cli.ts` | argument parsing, the commands, human and `--json` output |
| `installer.ts` | add, update and remove in one scope: fetching, placing as a repository, copy or link, dependencies, skills, the lock |
| `lock.ts` | `cookbooks-lock.json` and its JSON form |
| `manifest.ts` | reading, checking and editing cookbook.toml |
| `source.ts` | what a source string means |
| `git.ts` | the git command line: clones, checking out and moving to a ref, the state of a work tree |
| `skills_runner.ts` | the `npx skills` invocation, behind the `SkillsRunner` interface |
| `checker.ts` | the compile check, behind the `RunaChecker` interface |
| `cookbook_skills.ts` | `skill add` and `skill remove` |
| `scaffold.ts` | `init` |
| `template.ts` | `init --template` and `templates`: the built-in templates, fetching a template and starting a repository from it |
| `github.ts` | `owners` and `publish`: finding the GitHub token, the REST API, making the repository, origin and the push |

`RunaChecker` is the seam for the compiler, which both checks a cookbook and lists the skill folders its modules declare (the top-level `skills` of outline version 4): `RunaCcCliChecker` runs the `runa-cc` on PATH (`check --format json` and `outline`), and a checker that loads runa-cc's WebAssembly module and calls `runa_cc_check_cookbook` with the cookbook as JSON (runa-cc's docs/modules.md) can replace it without touching anything else. The same goes for `SkillsRunner`, which tests replace with a recorder.

## Tests

The tests use node:test and never touch the network, the user's git configuration or their skills. Each test builds a sandbox (`test/fixture.ts`): a temporary directory with a fake home, a project, work trees and bare repositories, and an environment of its own:

- `GIT_CONFIG_GLOBAL` points at an empty file and `GIT_CONFIG_NOSYSTEM=1`, so no user or system configuration is read;
- `protocol.file.allow=always` and `init.defaultBranch=main` are set through `GIT_CONFIG_COUNT`, so submodules can clone from `file://` URLs;
- `COOKBOOKS_GITHUB_BASE=file://<sandbox>/repos` turns `owner/repo` into a bare repository in the sandbox;
- `npx skills` is replaced by a `SkillsRunner` that records its calls, and runa-cc by `FakeRunaChecker`, which passes every check and lists the skill folders a test sets for each cookbook name, or, where a test exercises runa-cc's output, by a checker whose PATH holds nothing or a shell script;
- GitHub and roost are one HTTP server of the test's own on 127.0.0.1 (`test/publish.test.ts`), `COOKBOOKS_GITHUB_API` pointing at it: it makes each repository asked for as a bare repository in the sandbox and answers its `file://` path as `clone_url`, so `publish` pushes there. PATH is `/usr/bin:/bin` there, so the user's own GitHub CLI, and its token, is never reached; a fake `gh` is put on it where a test wants one.

To try the real `npx skills` by hand, run the built CLI in a scratch directory with `HOME` pointed at a scratch home, so neither the project's nor the home's skills directories are the user's.

## Releasing

A release is published to npm by GitHub Actions (`.github/workflows/publish.yml`) through npm's trusted publishing: no token is stored anywhere, and npm takes the package only from this repository's workflow, attaching its provenance. To release:

    npm version patch            # or minor, major: bumps package.json and tags v<version>
    git push --follow-tags

The workflow runs on the `v<version>` tag, checks the tag names the version in `package.json`, runs the tests, builds and publishes. npm knows the workflow as this package's trusted publisher: on npmjs.com, the package's Settings › Trusted Publisher names GitHub Actions, `rollrook-ai`, `cookbooks` and `publish.yml`.
