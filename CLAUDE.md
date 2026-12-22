# CLAUDE.md

## Commands

- `npm run ci` — lint + typecheck + test (local shorthand mirroring the CI
  workflow steps)
- `npm run lint` — oxlint (`.oxlintrc.json`: oxlint defaults — the `correctness`
  category as errors with the oxc and unicorn plugins)
- `npm run format` — oxfmt (writes in place). Deliberately kept out of `ci` and
  the CI workflow: a routine oxfmt version bump can change the formatting output
  and fail CI on files nobody touched. lint-staged formats staged files on
  commit instead.
- `npm run typecheck` — `tsc` (checks JSDoc types, `noEmit`)
- `npm run test` — full test suite (`node --test`); ~10s, spent almost entirely
  on spawning real git to build repo fixtures in temp dirs
- Single test: `node --test --test-name-pattern="force push"`

## What this is

A bin-only CLI (`lib/cli.js`) that wraps `commitlint` for the git `pre-push`
hook. Instead of guessing a commit range (`--from=origin/main`), it parses the
ref-update lines git feeds the hook on stdin
(`<local ref> <local sha> <remote ref> <remote sha>`) and lints exactly the
commits being pushed. There is no `main`, and `exports` exposes only
`./package.json`, so `lib/` is internal: renaming or reshaping its modules is
not a breaking change. Keep it that way — nothing imports this package.

## Architecture

Three source files:

- `lib/which.js` — a `which(name)` PATH lookup (no spawn). Executables are
  spawned by the absolute path this resolves once at startup, never by bare
  name: on macOS, every PATH directory that _doesn't_ contain the binary costs
  ~20ms per spawn, and npm prepends several `node_modules/.bin` entries, so an
  `npm test` run paid ~14 misses on every git call (~50s → ~10s). The tests use
  it for their own fixture setup too. It deliberately mirrors libuv's lookup
  (including trying only `.com`/`.exe` on Windows, _not_ `PATHEXT`) so it can
  only ever find the binary a bare-name spawn would have reached.
- `lib/git.js` — thin `spawnSync` git helpers. `output()` throws on failure;
  `maybeOutput()` returns `undefined`.
- `lib/cli.js` — everything else. The core flow in `main()`:
  1. Stdin is git's pre-push input, taken as is — the caller is never guessed
     from what kind of stream stdin is (TTY, pipe, null device, file), and there
     is no dry-run mode of our own: `git push --dry-run` runs the hook with the
     real ref updates. Empty input → exit 0 (git runs the hook with nothing to
     push when every ref is up to date). A TTY, or no input before the timeout →
     error. Arguments are ignored (hook scripts may forward git's remote name
     and URL).
  2. Filter to updates that publish commits (`publishesCommits()`): the remote
     ref is `refs/heads/*`, `refs/for/*` (Gerrit) or `refs/tags/*`, or the local
     ref is `refs/heads/*` or `HEAD`. A pushed annotated tag arrives as the tag
     object's sha, which `rev-list`/`log`/`merge-base` peel. Known, accepted
     limitation (documented in the README): `--not --remotes` covers only
     remote-tracking branches, and git doesn't record a tag's origin, so pushing
     fetched tags to another remote lints commits that only those tags reach —
     the way out is `--no-verify`. The remote ref matters because git reports
     the local ref as the push source _as typed_ — `git push origin HEAD~1:main`
     sends `HEAD~1`, a raw sha sends the sha. Branch deletions (all-zeros local
     sha, matched by `isZeroSha()` since SHA-256 repositories send 64 zeros) and
     notes (git's own message text) are skipped. Signature output
     (`log.showSignature`) is forced off for both our `git log` calls and
     commitlint's own range read.
  3. Commit set per update: `rev-list <localSha> ^<remoteSha> --not --remotes` —
     the `--not --remotes` exclusion is what guarantees commits already
     published to _any_ remote are never re-linted (a documented core promise).
     `^<remoteSha>` is only used when the sha is `commitExists()` locally.
  4. Range runs (each commitlint process costs ~0.5s): updates are taken largest
     first, and each update's commits not yet linted are linted with one
     `commitlint --from --to` invocation (inherited stdio) when they equal a
     plain `localSha ^<base>` range (`findRange()`), where `<base>` is the
     previous remote sha (only when it shares a merge base with `localSha`:
     commitlint 21 refuses a `--from` without one) or the parent of the oldest
     commit (covers new-branch pushes). The exact-set check is what keeps the
     `--not --remotes` exclusions and stops commits being linted twice. In the
     common case the first update carries every commit and the rest (e.g. the
     tag of a `--follow-tags` push) add none. When the oldest commit is a root
     (first push of a repository, orphan branches), `--from` can't include it,
     so the root is linted on its own and the range starts from it — two
     commitlint runs instead of one per commit. Commits no range covers (e.g. a
     branch that merged a published branch) are linted individually
     (`lintCommit()`) by piping `git log -1 --format=%B` output to commitlint's
     stdin (this preserves commitlint's default merge-commit ignores); a passing
     commit's stdout report is shown as warnings, its stderr passes through
     unlabeled. Queued stdout/stderr is flushed (`flushOutput()`) before any
     inherited-stdio spawn so reports can't interleave.

`resolveCommitlint()` locates the consuming project's own `@commitlint/cli` via
`require.resolve` from `process.cwd()` (so the user's config/version is used
even when `node_modules/.bin` isn't on PATH), then from this package's own
location (pnpm's auto-installed peer lives there, not in the project; `npx -p`
and global installs put the two side by side), and runs its script via
`process.execPath` — never by name, never with a shell. Resolution is
deliberately Node's own: whatever `require.resolve` finds (`NODE_PATH` included)
is used, with no lookup of our own to maintain. There is no PATH fallback. Test
fixtures link `node_modules/@commitlint` to this repo's copy (a junction on
Windows) so they resolve it like an installed project.

## Conventions and constraints

- Plain ESM JS + JSDoc types, no build step. This was a deliberate decision
  (bin-only package; Node won't type-strip `.ts` in `node_modules`).
- Zero-config CLI surface: no flags or options. Add options only when a real
  need appears.
- Tests (`test/cli.test.js`) exercise the real CLI as a subprocess against real
  git fixtures — no mocking. Follow that pattern for new tests; use the
  `createFixture()` helpers.
- Commit messages must be conventional commits — enforced by husky hooks,
  including this tool itself on pre-push (`.husky/pre-push` runs
  `node lib/cli.js`, dogfooding the working copy).
- Releases are fully automated via semantic-release on push to `main`/`next`.
  Never bump `"version"` (the `0.0.0-semantic-release` placeholder is
  intentional) and never edit CHANGELOG.md contents (release notes live on
  GitHub Releases). The release workflow prunes dev-only `package.json` fields
  (including `scripts.prepare`) before publish.
- devDependencies are exact-pinned; Renovate (preset
  `github>igordanchenko/renovate:lib`) manages updates. GitHub Actions are
  pinned to digests with `# vX.Y.Z` comments — keep that format when touching
  workflows.
