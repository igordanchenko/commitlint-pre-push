#!/usr/bin/env node

/**
 * A thin wrapper over commitlint that lints exactly the commits being pushed.
 *
 * Git invokes the pre-push hook with one line per ref on stdin:
 * `<local ref> <local sha> <remote ref> <remote sha>`. Instead of guessing a
 * commit range, this tool derives the precise set of commits from that input.
 * Stdin is always taken as that input: to preview a push, run
 * `git push --dry-run`, which runs the hook with the real ref updates.
 */

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { commitExists, commitMessage, commitSubject, haveMergeBase, isZeroSha, parentSha, revList } from "./git.js";

/**
 * @typedef {object} RefUpdate
 * @property {string} localRef
 * @property {string} localSha
 * @property {string} remoteRef
 * @property {string} remoteSha
 */

/**
 * Deadline for the first chunk of stdin. Git writes the ref-update lines
 * immediately after spawning the hook, so a couple of seconds is generous.
 * Without it, a caller that keeps stdin open without writing (a CI wrapper,
 * a shell pipeline) would block the read forever.
 */
const STDIN_TIMEOUT_MS = 2000;

/** Whether {@link readStdin} gave up waiting and forced an end-of-input. */
let stdinTimedOut = false;

/** @returns {Promise<string>} */
async function readStdin() {
  // decode via StringDecoder so multibyte sequences split across chunks survive
  process.stdin.setEncoding("utf8");
  const timer = setTimeout(() => {
    stdinTimedOut = true;
    // inject EOF - the only way to end the iteration that works for every
    // kind of stdin and never throws (destroy() raises ERR_STREAM_PREMATURE_CLOSE)
    process.stdin.push(null);
  }, STDIN_TIMEOUT_MS);
  let input = "";
  for await (const chunk of process.stdin) {
    clearTimeout(timer);
    input += chunk;
  }
  clearTimeout(timer);
  return input;
}

const SHA = "[0-9a-f]{40}|[0-9a-f]{64}";

/** `<local ref> <local sha> <remote ref> <remote sha>` */
const REF_UPDATE_LINE = new RegExp(`^(.+?)\\s+(${SHA})\\s+(\\S+)\\s+(${SHA})$`);

/**
 * @param {string} input
 * @returns {RefUpdate[]}
 */
function parseRefUpdates(input) {
  return input
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      // anchor on the last three fields: the local ref is the push source as
      // typed and may contain spaces (`git push origin 'HEAD@{1 day ago}:main'`),
      // while shas and remote refnames never do. Shas must be full hex object
      // names (SHA-1 or SHA-256), as git sends them: they are passed to git and
      // commitlint as arguments, where a token like `--all` would be an option.
      const [, localRef, localSha, remoteRef, remoteSha] = REF_UPDATE_LINE.exec(line) ?? [];
      if (!localRef || !localSha || !remoteRef || !remoteSha) {
        throw new Error(`unexpected pre-push input: "${line}"`);
      }
      return { localRef, localSha, remoteRef, remoteSha };
    });
}

/**
 * Commits introduced by a ref update: reachable from the local sha, but not
 * from the previous remote sha (when known locally) or from any
 * remote-tracking ref.
 * @param {RefUpdate} update
 * @returns {string[]}
 */
function commitsBeingPushed({ localSha, remoteSha }) {
  const exclude = !isZeroSha(remoteSha) && commitExists(remoteSha) ? [`^${remoteSha}`] : [];
  return revList([localSha, ...exclude, "--not", "--remotes"]);
}

/**
 * Whether a ref update publishes commits that should be linted: a branch, a
 * Gerrit review, or a tag - a tag publishes the commits it points at as much
 * as a branch does. Deletions (all-zeros local sha) and notes never do. The
 * remote ref is the reliable signal: git reports the local ref as the push
 * source exactly as typed, so a push like `HEAD~1:main` or `<sha>:main`
 * arrives with a local ref that names no branch. A branch (or `HEAD`, as in
 * Gerrit's `HEAD:refs/for/main`) on the local side counts too.
 *
 * A pushed annotated tag arrives as the tag object's sha, not its commit's;
 * `rev-list`, `log` and `merge-base` all peel it. A tag of a tree or blob
 * lists no commits.
 * @param {RefUpdate} update
 * @returns {boolean}
 */
function publishesCommits({ localRef, localSha, remoteRef }) {
  return (
    !isZeroSha(localSha) &&
    (remoteRef.startsWith("refs/heads/") ||
      remoteRef.startsWith("refs/for/") ||
      remoteRef.startsWith("refs/tags/") ||
      localRef.startsWith("refs/heads/") ||
      localRef === "HEAD")
  );
}

const require = createRequire(import.meta.url);

/** @type {string | undefined} */
let commitlintBin;

/**
 * @param {string[] | undefined} paths where to start the lookup; `undefined`
 * starts from this module's own location
 * @returns {string | undefined} the path of `@commitlint/cli`'s package.json
 */
function resolveCommitlintPackage(paths) {
  try {
    return require.resolve("@commitlint/cli/package.json", paths && { paths });
  } catch {
    return undefined;
  }
}

/**
 * Locate the `commitlint` script, from the project first: resolved from the
 * current working directory, so the project's config and version are used
 * whether or not `node_modules/.bin` is on the PATH. Failing that, from this
 * package's own location, which finds the commitlint installed for its peer
 * dependency: pnpm installs a missing peer next to the package rather than in
 * the project, and `npx -p` or a global install puts the two side by side.
 * Both lookups are Node's own `require.resolve`, so whatever Node resolves
 * (`NODE_PATH` included) is used as is. There is no PATH fallback: the lookup
 * next to this package covers the installs it served. The script runs through
 * `process.execPath`, never by name, so no shell is ever needed (not even for
 * Windows' `.cmd` shims).
 * @returns {string}
 */
function resolveCommitlint() {
  if (!commitlintBin) {
    const packageJson = resolveCommitlintPackage([process.cwd()]) ?? resolveCommitlintPackage(undefined);
    if (!packageJson) throw new Error("@commitlint/cli not found - please install it in the project");
    /** @type {{ bin?: string | Record<string, string> }} */
    const { bin } = require(packageJson);
    const relative = typeof bin === "string" ? bin : bin?.commitlint;
    if (!relative) {
      throw new Error(`no commitlint executable in ${dirname(packageJson)} - please reinstall @commitlint/cli`);
    }
    commitlintBin = join(dirname(packageJson), relative);
  }
  return commitlintBin;
}

/**
 * The environment for commitlint, with `log.showSignature` forced off: with it
 * on, the `git log` that commitlint runs for `--from --to` prints signature
 * checks into each commit message, so every signed commit fails to parse.
 * Appended to `GIT_CONFIG_PARAMETERS`, where git passes `git -c` settings to
 * the hook: it overrides the repository and user config and `GIT_CONFIG_COUNT`
 * entries, and as the last entry it wins over any `-c log.showSignature=true`
 * the caller set, whose other entries it keeps.
 * @returns {NodeJS.ProcessEnv}
 */
function commitlintEnv() {
  const parameters = process.env.GIT_CONFIG_PARAMETERS;
  return {
    ...process.env,
    GIT_CONFIG_PARAMETERS: `${parameters ? `${parameters} ` : ""}'log.showSignature=false'`,
  };
}

/**
 * @param {string[]} args
 * @param {import("node:child_process").SpawnSyncOptionsWithStringEncoding} [options]
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
function commitlint(args, options) {
  const result = spawnSync(process.execPath, [resolveCommitlint(), ...args], {
    encoding: "utf8",
    // captured reports are unbounded too (see the same setting in git.js)
    maxBuffer: Infinity,
    env: commitlintEnv(),
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

/**
 * @param {string[]} a
 * @param {string[]} b
 * @returns {boolean}
 */
function sameCommits(a, b) {
  return a.length === b.length && a.every((sha, index) => sha === b[index]);
}

/** @returns {Promise<number>} */
async function main() {
  // Stdin is git's pre-push input, taken as is: the caller is never guessed
  // from what kind of stream stdin is. Git always connects a pipe, so a
  // terminal means the tool was run by hand.
  if (process.stdin.isTTY) {
    throw new Error("expected git's pre-push input on stdin - to preview a push, run `git push --dry-run`");
  }
  const input = await readStdin();
  if (stdinTimedOut) {
    throw new Error("timed out waiting for git's pre-push input on stdin");
  }

  const updates = parseRefUpdates(input);
  // git runs the hook even when there is nothing to push (every ref is up to
  // date), with stdin closed before a single line
  if (updates.length === 0) {
    console.log("commitlint-pre-push: no ref updates on stdin, nothing to lint");
    return 0;
  }

  const pushed = updates.filter(publishesCommits).map((update) => ({ update, commits: commitsBeingPushed(update) }));

  const commits = [...new Set(pushed.flatMap((entry) => entry.commits))];

  if (commits.length === 0) {
    console.log("commitlint-pre-push: no new commits to lint");
    return 0;
  }

  console.log(`commitlint-pre-push: linting ${commits.length} commit${commits.length === 1 ? "" : "s"}`);

  // Every commitlint process costs a Node.js startup plus loading the
  // config, so commits are linted in as few runs as possible: each ref
  // update's commits that no earlier run covered are linted as one
  // `commitlint --from --to` range when they form one. Updates go largest
  // first, so in the common case the first one carries every commit and
  // the rest add nothing of their own (a `--follow-tags` push sends its tag
  // with the same commits as the branch), and stacked branches pushed
  // together take one run each. Whatever no range covers (a root commit, or
  // the commits of a branch that merged a published branch, which no plain
  // range can reproduce) is linted commit by commit.
  const linted = new Set();
  let failed = false;
  for (const { update, commits: updateCommits } of pushed.toSorted((a, b) => b.commits.length - a.commits.length)) {
    const range = findRange(
      update,
      updateCommits.filter((sha) => !linted.has(sha)),
    );
    if (!range) continue;
    for (const sha of range.commits) linted.add(sha);
    // the child writes straight to the inherited fds, so anything still
    // queued in our streams would land after (or inside) its report
    await flushOutput();
    const { status } = commitlint(["--from", range.base, "--to", update.localSha], {
      encoding: "utf8",
      stdio: "inherit",
    });
    if (status !== 0) failed = true;
  }

  for (const sha of commits) {
    if (!linted.has(sha) && !lintCommit(sha)) failed = true;
  }
  return failed ? 1 : 0;
}

/**
 * Find a `commitlint --from <base> --to <local sha>` range that lints exactly
 * the given commits of a ref update (`commits` in the result), or `undefined`
 * when none does.
 *
 * The previous remote sha is the natural base, but it is unusable when the
 * ref is new (all-zeros sha) or the sha was never fetched - the parent of the
 * oldest commit covers those. A base is used only when its plain range
 * reproduces the exact commit set, so neither the `--not --remotes`
 * exclusions nor the commits that an earlier range already linted are ever
 * lost. The remote sha must also share history with the local sha: commitlint
 * refuses a `--from` with no merge base (a force push over an unrelated
 * history, or a shallow clone that cuts off the shared commits), and a plain
 * range would still reproduce the commit set there.
 *
 * A root commit has no parent to serve as the base, and `--from` excludes its
 * own commit, so when the oldest commit is a root (the first push of a
 * repository, an orphan branch) the range starts from it and leaves the root
 * out, to be linted on its own - two commitlint processes instead of one per
 * commit.
 * @param {RefUpdate} update
 * @param {string[]} commits the commits to lint, oldest first
 * @returns {{ base: string, commits: string[] } | undefined}
 */
function findRange({ localSha, remoteSha }, commits) {
  const oldest = commits[0];
  if (!oldest) return undefined;
  /** @type {{ base: string, commits: string[] }[]} */
  const candidates = [];
  if (!isZeroSha(remoteSha) && commitExists(remoteSha) && haveMergeBase(remoteSha, localSha)) {
    candidates.push({ base: remoteSha, commits });
  }
  const parent = parentSha(oldest);
  if (!parent) {
    if (commits.length > 1) candidates.push({ base: oldest, commits: commits.slice(1) });
  } else if (parent !== remoteSha) {
    candidates.push({ base: parent, commits });
  }
  return candidates.find((range) => sameCommits(range.commits, revList([localSha, `^${range.base}`])));
}

/**
 * Arguments that give a captured commitlint run the colors it picks in a range
 * run. A range run writes to our stdout, so commitlint colors its output when
 * that is a terminal (and `TERM` isn't `dumb`); a captured run sees a pipe and
 * would never color. `--color` forces the colors in both chalk (commitlint 19)
 * and picocolors (commitlint 20+); `NO_COLOR` still wins in picocolors, as it
 * does in a range run.
 */
const COLOR_ARGS = process.stdout.isTTY && process.env.TERM !== "dumb" ? ["--color"] : [];

/**
 * Lint a single commit by piping its message to commitlint, printing the
 * report (if any) under the commit's sha and subject.
 * @param {string} sha
 * @returns {boolean} whether the commit passed
 */
function lintCommit(sha) {
  const message = commitMessage(sha);
  // commitlint drops blank messages from its input in every mode, so the
  // `--from --to` path passes a commit made with `--allow-empty-message` -
  // match it here, where commitlint would otherwise fail on the empty stdin
  // with its help screen
  if (!message.trim()) return true;
  const result = commitlint(COLOR_ARGS, { encoding: "utf8", input: message });
  if (result.status !== 0) {
    const report = `${result.stdout}${result.stderr}`.trim();
    process.stderr.write(`✖ ${sha.slice(0, 7)} ${commitSubject(sha)}\n${report}\n\n`);
    return false;
  }
  // a passing commit's report on stdout means warnings - surface them, as the
  // `--from --to` path does via inherited stdio. Anything on stderr is not a
  // lint result (e.g. a deprecation notice from the user's config), so it
  // passes through without a header.
  const warnings = result.stdout.trim();
  if (warnings) process.stdout.write(`⚠ ${sha.slice(0, 7)} ${commitSubject(sha)}\n${warnings}\n\n`);
  process.stderr.write(result.stderr);
  return true;
}

/**
 * Wait until everything written to stdout/stderr so far has been handed to
 * the OS - stdout/stderr writes may be asynchronous (depending on the
 * platform and what the stream is connected to), so queued output can
 * otherwise trail a child process with inherited stdio or be cut off by
 * `process.exit()`.
 * @returns {Promise<void>}
 */
async function flushOutput() {
  await Promise.all(
    [process.stdout, process.stderr].map((stream) => new Promise((resolve) => stream.write("", () => resolve(0)))),
  );
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`commitlint-pre-push: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}

if (stdinTimedOut) {
  // The abandoned stdin read still holds the event loop open, so the process
  // would never exit on its own. Flush stdout/stderr first, or process.exit()
  // could truncate them.
  await flushOutput();
  process.exit();
}
