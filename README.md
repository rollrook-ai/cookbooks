# cookbooks

`cookbooks` installs Runa cookbooks on a machine, the way `npx skills` installs agent skills. It fetches a cookbook from GitHub, any git URL or a local directory (a repository is installed as a git clone you can edit, commit and push in place), puts its dependencies beside it, installs the skills it brings for Claude Code and Codex, and records all of it in a lock file that rook and RollRook read. It also starts new cookbooks, from scratch or from a template, pins their skills as git submodules, compile-checks them with runa-cc and publishes them to GitHub.

## Usage

    npx @rollrook-ai/cookbooks add rollrook-ai/gwatch-cookbook        # into ./.cookbooks
    npx @rollrook-ai/cookbooks add rollrook-ai/gwatch-cookbook -g     # into ~/.cookbooks
    npx @rollrook-ai/cookbooks ls
    npx @rollrook-ai/cookbooks update
    npx @rollrook-ai/cookbooks rm gwatch-cuda-auto-optimization

To write a cookbook:

    npx @rollrook-ai/cookbooks init my-cookbook && cd my-cookbook && git init
    npx @rollrook-ai/cookbooks skill add rollrook-ai/G-Watch@v1.0 --path skills/gwatch-cuda-pc-sampling
    npx @rollrook-ai/cookbooks check
    npx @rollrook-ai/cookbooks add . --link        # use this checkout in place, edits and all

Or start from a template, a cookbook whose files and pinned skills are copied, and publish it:

    npx @rollrook-ai/cookbooks init tidy-issues --template bye-world --description "Triage a repository's open issues."
    npx @rollrook-ai/cookbooks publish tidy-issues --owner my-org --private

Every command takes `--json`. See [docs/commands.md](docs/commands.md) for every command, flag and JSON shape, [docs/installing.md](docs/installing.md) for how installs, dependencies, skills and the lock file work, and [docs/development.md](docs/development.md) for building and testing.
