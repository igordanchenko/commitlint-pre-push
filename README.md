<div align="center">

<img alt="" src=".github/assets/logo.webp" width="180" height="180" />

# commitlint-pre-push

[![Package](https://img.shields.io/npm/v/commitlint-pre-push.svg?color=blue)](https://www.npmjs.com/package/commitlint-pre-push)
[![Node](https://img.shields.io/node/v/commitlint-pre-push.svg?color=blue)](https://www.npmjs.com/package/commitlint-pre-push)
[![CI](https://img.shields.io/github/actions/workflow/status/igordanchenko/commitlint-pre-push/release.yml?branch=main&label=CI&color=blue)](https://github.com/igordanchenko/commitlint-pre-push/actions/workflows/release.yml)
[![License](https://img.shields.io/npm/l/commitlint-pre-push.svg?color=blue)](https://github.com/igordanchenko/commitlint-pre-push/blob/main/LICENSE)

Lint exactly the commits being pushed — an accurate
[commitlint](https://commitlint.js.org/) wrapper for the `pre-push` git hook.

</div>

## Why

The typical `pre-push` hook recipe guesses which commits are being pushed:

```shell
npx --no -- commitlint --from=origin/main --to=HEAD
```

This guess is wrong in many everyday scenarios:

- `origin/main` is stale or doesn't exist locally
- the branch was forked from another branch, so already-published commits get
  re-linted and can block the push
- pushing multiple refs at once
- force pushes
- pushing tags or deleting branches

Git already tells the `pre-push` hook exactly what is being pushed — one line
per ref on stdin:

```text
<local ref> <local sha> <remote ref> <remote sha>
```

`commitlint-pre-push` parses that input and derives the precise set of commits
for each ref update:

- **branch update** — commits between the remote sha and the local sha
- **new branch** — commits not yet on any remote-tracking branch
- **force push** — only the replacement commits
- **tag** — commits reachable from the tag that aren't on any remote-tracking
  branch yet (tagging an already-published commit adds nothing)
- **branch deletion / notes** — nothing to lint, skipped
- **multiple refs** — each ref's commits, deduplicated

In every case, commits already present on _any_ remote-tracking branch are
excluded, so published commits are never re-linted — even when the branch was
forked from another feature branch.

It then runs your project's own commitlint (your config, your version) on
exactly those commits.

Skipping published commits relies on remote-tracking branches: apart from the
previous value of the ref being pushed, they're the only record of what a remote
already has, so a commit that none of them reach counts as unpublished. This
matters in two cases:

- Git doesn't record where a tag came from, so fetched tags count as your own.
  Pushing tags fetched from one remote to another (e.g., when copying a
  repository to a new host) lints any commits that only those tags reach.
- A clone without remote-tracking branches, such as a CI checkout of a single
  tag or commit, knows little of what the remote already has. Moving a tag from
  such a clone (e.g., `git tag -f v1 && git push -f origin v1`) can lint commits
  that are already published.

If such commits don't pass your commitlint config, push with `--no-verify`.

## Installation

```shell
npm install -D commitlint-pre-push
```

## Usage

Add it to your `pre-push` hook. That's it — zero configuration.

The remote, refs, and commit ranges all come from the data git passes to the
hook on stdin, so the tool must receive that stdin unchanged. Hook managers that
consume stdin themselves or don't forward it are not supported: the tool sees no
ref updates and lints nothing, just as when there is nothing to push. The same
goes for a hook script that runs other commands: if a command before the tool
reads stdin, the tool gets nothing. Run the tool first, or give that command its
own stdin (e.g., `some-command < /dev/null`).

The tool is meant to run only from the hook: when run in a terminal, or when
stdin stays open without input for a couple of seconds, it fails instead of
guessing what to lint.

### husky

With [husky](https://typicode.github.io/husky/), which passes git's stdin
through:

```shell
# .husky/pre-push
commitlint-pre-push
```

### lefthook

[lefthook](https://lefthook.dev/) passes git's stdin to a command only with
`use_stdin: true` — without it, the tool sees no ref updates and lints nothing:

```yaml
# lefthook.yml
pre-push:
  commands:
    commitlint:
      run: npx --no -- commitlint-pre-push
      use_stdin: true
```

lefthook skips pre-push commands when the pushed commits change no files, so a
push of only empty commits isn't linted.

### Plain git hook

A plain `.git/hooks/pre-push` hook (make it executable with
`chmod +x .git/hooks/pre-push`):

```shell
#!/bin/sh
npx --no -- commitlint-pre-push
```

### pre-commit

[pre-commit](https://pre-commit.com/) reads git's stdin itself and doesn't pass
it to its hooks, so the tool can't run as one of pre-commit's hooks. Run it
beside pre-commit instead.

With git 2.54 or later, add it as a config-based hook. Git runs it alongside any
`pre-push` hook that pre-commit installs and gives each hook its own copy of
git's stdin:

```shell
git config hook.commitlint-pre-push.event pre-push
git config hook.commitlint-pre-push.command "npx --no -- commitlint-pre-push"
```

With older git, if pre-commit manages only the `pre-commit` hook (its default),
use the [plain git hook](#plain-git-hook) above. If pre-commit manages the
`pre-push` hook too, save the plain git hook as `.git/hooks/pre-push.legacy`
instead (make it executable with `chmod +x .git/hooks/pre-push.legacy`).
pre-commit runs it before its own pre-push hooks and passes it a copy of git's
stdin. `pre-commit install` does this rename itself when it finds an existing
`pre-push` hook, but `pre-commit install -f` deletes the legacy hook.

### Preview a push

`git push --dry-run` runs the `pre-push` hook with the real ref updates without
pushing anything, so it shows exactly what a push would lint and fails if a
commit wouldn't pass:

```shell
git push --dry-run
```

## Requirements

- Node.js >= 22
- [@commitlint/cli](https://www.npmjs.com/package/@commitlint/cli) >= 19,
  installed in your project or next to `commitlint-pre-push` (where pnpm
  installs it automatically as a peer dependency)
- [commitlint configuration](https://commitlint.js.org/reference/configuration.html)
  in your project (see the
  [setup guide](https://commitlint.js.org/guides/getting-started.html))

## License

MIT © 2026 [Igor Danchenko](https://github.com/igordanchenko)
