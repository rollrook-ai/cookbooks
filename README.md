# cookbooks

`cookbooks` installs Runa cookbooks on a machine, the way `npx skills` installs agent skills. It fetches a cookbook from GitHub, any git URL or a local directory (a repository is installed as a git clone you can edit, commit and push in place), puts its dependencies beside it, installs the skills it brings for Claude Code and Codex, and records all of it in a lock file that rook and RollRook read. It also starts new cookbooks, from scratch or from a template, pins their skills as git submodules, compile-checks them with runa-cc and publishes them to GitHub.

## Usage

    npx cookbooks add rollrook-ai/gwatch-cookbook        # into ./.cookbooks
    npx cookbooks add rollrook-ai/gwatch-cookbook -g     # into ~/.cookbooks
    npx cookbooks ls
    npx cookbooks update
    npx cookbooks rm gwatch-cuda-auto-optimization

To write a cookbook:

    npx cookbooks init my-cookbook && cd my-cookbook && git init
    npx cookbooks skill add rollrook-ai/G-Watch@v1.0 --path skills/gwatch-cuda-pc-sampling
    npx cookbooks check
    npx cookbooks add . --link        # use this checkout in place, edits and all

Or start from a template, a cookbook whose files and pinned skills are copied, and publish it:

    npx cookbooks init tidy-issues --template bye-world --description "Triage a repository's open issues."
    npx cookbooks publish tidy-issues --owner my-org --private

Every command takes `--json`. See [docs/commands.md](docs/commands.md) for every command, flag and JSON shape, [docs/installing.md](docs/installing.md) for how installs, dependencies, skills and the lock file work, and [docs/development.md](docs/development.md) for building and testing.
