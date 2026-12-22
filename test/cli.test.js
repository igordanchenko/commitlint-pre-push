import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { which } from "../lib/which.js";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(projectRoot, "lib", "cli.js");

const ZERO_SHA = "0".repeat(40);

// by absolute path: a bare name would make every one of the hundreds of
// fixture-setup calls redo the PATH lookup, which is expensive under npm
const gitBinary = which("git") ?? "git";

// Isolate git from the developer's global/system config. os.devNull would be
// ideal, but Git for Windows can't open `\\.\nul` as a config file
// ("unable to access '//./nul'"), so point at a real empty file instead.
const emptyGitConfig = join(mkdtempSync(join(os.tmpdir(), "commitlint-pre-push-config-")), "gitconfig");
writeFileSync(emptyGitConfig, "");

// the naive approach's commitlint, run the way the tool runs it: by path
const commitlintBin = join(projectRoot, "node_modules", "@commitlint", "cli", "cli.js");

// the commitlint every fixture links to (CI swaps in older majors)
const commitlintMajor = Number(
  JSON.parse(
    readFileSync(join(projectRoot, "node_modules", "@commitlint", "cli", "package.json"), "utf8"),
  ).version.split(".")[0],
);

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyGitConfig,
  GIT_CONFIG_SYSTEM: emptyGitConfig,
};

/**
 * @typedef {object} RunResult
 * @property {number | null} status
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, input?: string | Buffer[], shell?: boolean, keepStdinOpen?: boolean }} options
 * @returns {Promise<RunResult>}
 */
function run(command, args, { cwd, env: environment = env, input = "", shell = false, keepStdinOpen = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: environment, shell });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.on("error", () => {});
    if (keepStdinOpen) {
      // hold the pipe open without writing; release it once the child exits
      // so the `close` event (which waits on all stdio) can fire
      child.on("exit", () => child.stdin.end());
    } else if (Array.isArray(input)) {
      // deliver each buffer as a separate chunk; the pause must outlast the
      // child's startup, or the writes coalesce in the pipe buffer and arrive
      // as a single chunk before the child begins reading
      (async () => {
        for (const [index, chunk] of input.entries()) {
          if (index > 0) await delay(500);
          child.stdin.write(chunk);
        }
        child.stdin.end();
      })().catch(reject);
    } else {
      child.stdin.end(input);
    }
  });
}

/**
 * @param {string} cwd
 * @param {...string} args
 * @returns {Promise<string>}
 */
async function git(cwd, ...args) {
  const result = await run(gitBinary, args, { cwd });
  assert.equal(result.status, 0, `\`git ${args.join(" ")}\` failed: ${result.stderr}`);
  return result.stdout.trim();
}

/**
 * @param {string} dir
 * @param {string} stdin
 * @returns {Promise<RunResult>}
 */
function runCli(dir, stdin) {
  return run(process.execPath, [cliPath], { cwd: dir, input: stdin });
}

/** @param {RunResult} result */
function combinedOutput(result) {
  return `${result.stdout}${result.stderr}`;
}

/** @param {import("node:test").TestContext} context */
function tempDir(context) {
  const dir = mkdtempSync(join(os.tmpdir(), "commitlint-pre-push-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * @param {import("node:test").TestContext} context
 * @param {{ objectFormat?: "sha1" | "sha256", commitlint?: boolean }} [options]
 */
async function createFixture(context, { objectFormat = "sha1", commitlint = true } = {}) {
  const dir = tempDir(context);

  const remote = join(dir, "remote.git");
  const repo = join(dir, "repo");
  await git(dir, "init", "--bare", "--initial-branch=main", `--object-format=${objectFormat}`, remote);
  await git(dir, "init", "--initial-branch=main", `--object-format=${objectFormat}`, repo);
  await git(repo, "config", "user.name", "Test");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "remote", "add", "origin", remote);

  writeFileSync(
    join(repo, "commitlint.config.mjs"),
    "export default { rules: { 'type-empty': [2, 'never'], 'subject-empty': [2, 'never'] } };\n",
  );
  if (commitlint) {
    // the project's own @commitlint/cli, as an installed project has it; a
    // junction on Windows, which needs no symlink privilege
    mkdirSync(join(repo, "node_modules"));
    symlinkSync(
      join(projectRoot, "node_modules", "@commitlint"),
      join(repo, "node_modules", "@commitlint"),
      "junction",
    );
  }

  /**
   * @param {string} ref
   * @returns {Promise<string>}
   */
  const sha = (ref = "HEAD") => git(repo, "rev-parse", ref);
  /** @param {...string} args */
  const push = (...args) => git(repo, "push", "origin", ...args);

  return {
    repo,
    /** @param {...string} args */
    git: (...args) => git(repo, ...args),
    sha,
    /**
     * @param {string} message
     * @returns {Promise<string>}
     */
    async commit(message) {
      await git(repo, "commit", "--allow-empty", "-m", message);
      return sha();
    },
    push,
    /**
     * Merge a newly published side branch into the current branch. The
     * commits being pushed then form no plain range (any range would take in
     * the published commit too), which forces the per-commit path.
     * @param {string} base the published commit to fork the side branch from
     * @returns {Promise<string>} the merge commit's sha
     */
    async mergePublished(base) {
      // built with commit-tree, so neither the branch nor the worktree moves
      const published = await git(repo, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "feat: published");
      await push(`${published}:refs/heads/published`);
      await git(repo, "merge", "--no-ff", "-m", "Merge branch 'published'", published);
      return sha();
    },
    /** Install the CLI as the repository's real pre-push hook. */
    installHook() {
      // forward slashes: Git for Windows runs hooks with its own sh
      const quote = (/** @type {string} */ path) => `"${path.replaceAll("\\", "/")}"`;
      writeFileSync(
        join(repo, ".git", "hooks", "pre-push"),
        // forward git's arguments (remote name and URL), as hook scripts may
        `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cliPath)} "$@"\n`,
        { mode: 0o755 },
      );
    },
    /**
     * Push through the installed hook, which may reject the push.
     * @param {...string} args
     */
    pushThroughHook: (...args) => run(gitBinary, ["push", "origin", ...args], { cwd: repo }),
    /** @param {string} stdin */
    run: (stdin) => runCli(repo, stdin),
    /**
     * @param {string} ref
     * @param {string} localSha
     * @param {string} remoteSha
     * @returns {string}
     */
    refUpdate: (ref, localSha, remoteSha) => `${ref} ${localSha} ${ref} ${remoteSha}\n`,
  };
}

// Without this the PATH lookup is unfalsifiable: every caller falls back to the
// bare name, so a resolver that silently found nothing - on Windows especially,
// where the extension handling differs - would leave the whole suite green.
describe("which", () => {
  it("resolves git to an absolute path that actually runs", async () => {
    const resolved = which("git");

    assert.ok(resolved, "git was not found on the PATH");
    assert.ok(isAbsolute(resolved), `expected an absolute path, got "${resolved}"`);

    const result = await run(resolved, ["--version"], { cwd: projectRoot });

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /^git version /);
  });

  it("returns undefined when the executable is not on the PATH", () => {
    assert.equal(which("commitlint-pre-push-no-such-executable"), undefined);
  });
});

describe("commitlint-pre-push", { concurrency: os.availableParallelism() }, () => {
  it("passes a normal branch update with a good commit", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    const remoteSha = await fixture.sha("origin/main");
    await fixture.commit("feat: another change");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", await fixture.sha(), remoteSha));

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /linting 1 commit\b/);
  });

  it("rejects a normal branch update with a bad commit", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    const remoteSha = await fixture.sha("origin/main");
    await fixture.commit("bad commit message");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", await fixture.sha(), remoteSha));

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(combinedOutput(result), /type may not be empty/);
  });

  it("does not re-lint commits already pushed to another branch", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("-u", "main");
    await fixture.git("checkout", "-b", "feature-a");
    await fixture.commit("bad commit message on feature-a");
    await fixture.push("feature-a");
    await fixture.git("checkout", "-b", "feature-b");
    const localSha = await fixture.commit("feat: new work");

    const result = await fixture.run(fixture.refUpdate("refs/heads/feature-b", localSha, ZERO_SHA));

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /linting 1 commit\b/);

    // the naive `commitlint --from origin/main` approach fails on the same push
    const naiveResult = await run(
      process.execPath,
      [commitlintBin, "--from", await fixture.sha("origin/main"), "--to", localSha],
      { cwd: fixture.repo },
    );
    assert.notEqual(naiveResult.status, 0);
  });

  it("lints every commit on the first push of a new repository", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    const badSha = await fixture.commit("bad commit message");
    const localSha = await fixture.commit("feat: more work");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", localSha, ZERO_SHA));

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stdout, /linting 3 commits\b/);
    assert.match(combinedOutput(result), /type may not be empty/);
    // only the root commit is linted on its own; everything after it goes
    // through a single range invocation, not the per-commit loop
    assert.doesNotMatch(result.stderr, new RegExp(`✖ ${badSha.slice(0, 7)} `));
  });

  it("lints a bad root commit on the first push of a new repository", async (context) => {
    const fixture = await createFixture(context);
    const rootSha = await fixture.commit("bad root commit");
    await fixture.commit("feat: more work");
    const localSha = await fixture.commit("feat: even more work");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", localSha, ZERO_SHA));

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stdout, /linting 3 commits\b/);
    assert.match(result.stderr, new RegExp(`✖ ${rootSha.slice(0, 7)} bad root commit`));
  });

  it("lints a repository whose only commit is the root", async (context) => {
    const fixture = await createFixture(context);
    const localSha = await fixture.commit("feat: initial");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", localSha, ZERO_SHA));

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /linting 1 commit\b/);
  });

  it("skips branch deletions", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("bad commit message");
    await fixture.push("main");

    const result = await fixture.run(`(delete) ${ZERO_SHA} refs/heads/main ${await fixture.sha("origin/main")}\n`);

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /no new commits to lint/);
  });

  it("handles the 64-zero sha of a SHA-256 repository", async (context) => {
    const fixture = await createFixture(context, { objectFormat: "sha256" });
    await fixture.commit("bad commit message");
    await fixture.push("main");
    const zeroSha = "0".repeat(64);

    const deletion = await fixture.run(`(delete) ${zeroSha} refs/heads/main ${await fixture.sha("origin/main")}\n`);
    assert.equal(deletion.status, 0, combinedOutput(deletion));
    assert.match(deletion.stdout, /no new commits to lint/);

    await fixture.git("checkout", "-b", "feature");
    const localSha = await fixture.commit("another bad message");
    const newBranch = await fixture.run(fixture.refUpdate("refs/heads/feature", localSha, zeroSha));
    assert.equal(newBranch.status, 1, combinedOutput(newBranch));
    assert.match(newBranch.stdout, /linting 1 commit\b/);
  });

  it("lints the unpublished commits of a tag push", async (context) => {
    const fixture = await createFixture(context);
    const localSha = await fixture.commit("bad commit message");
    await fixture.git("tag", "v1.0.0");

    const result = await fixture.run(fixture.refUpdate("refs/tags/v1.0.0", localSha, ZERO_SHA));

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(combinedOutput(result), /type may not be empty/);
  });

  it("lints annotated tag pushes through the hook", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    fixture.installHook();

    // a tag of a published commit adds nothing to lint
    await fixture.git("tag", "-a", "-m", "release", "v1");
    const published = await fixture.pushThroughHook("v1");
    assert.equal(published.status, 0, combinedOutput(published));
    assert.match(published.stdout, /no new commits to lint/);

    // so does a tag of a tree
    await fixture.git("tag", "tree", await fixture.sha("HEAD^{tree}"));
    const tree = await fixture.pushThroughHook("tree");
    assert.equal(tree.status, 0, combinedOutput(tree));

    // git sends the tag object's sha, not the commit's; moving the tag sends
    // the old tag object as the remote sha
    await fixture.commit("bad commit message");
    await fixture.git("tag", "-f", "-a", "-m", "release", "v1");
    const moved = await fixture.pushThroughHook("--force", "v1");
    assert.notEqual(moved.status, 0, combinedOutput(moved));
    assert.match(combinedOutput(moved), /linting 1 commit\b/);
    assert.match(combinedOutput(moved), /type may not be empty/);
  });

  it("lints a --follow-tags push as a single range", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    fixture.installHook();
    await fixture.commit("feat: good");
    await fixture.commit("bad commit message");
    await fixture.git("tag", "-a", "-m", "release", "v1");

    // the branch and the tag carry the same two commits
    const result = await fixture.pushThroughHook("--follow-tags", "main");

    assert.notEqual(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /linting 2 commits\b/);
    assert.match(combinedOutput(result), /type may not be empty/);
    // a single range invocation reports through commitlint itself, without the
    // per-commit loop's `✖ <sha> <subject>` failure headers
    assert.doesNotMatch(result.stderr, /✖ [0-9a-f]{7} /);
  });

  // git reports the push source as typed (e.g.
  // `git push origin HEAD~1:refs/heads/x` sends
  // `HEAD~1 <sha> refs/heads/x <sha>`), so the remote ref decides
  for (const [name, localRef, remoteRef, tagArgs] of [
    ["a revision expression to a branch", "HEAD~1", "refs/heads/feature"],
    ["a raw sha to a branch", undefined, "refs/heads/feature"],
    ["a lightweight tag to a branch", "refs/tags/v1.0.0", "refs/heads/release", []],
    // the local sha is the tag object itself, which git peels to the commit
    ["an annotated tag to a branch", "refs/tags/v1.0.0", "refs/heads/release", ["-a", "-m", "release"]],
    ["a raw sha for Gerrit review", undefined, "refs/for/main"],
  ]) {
    it(`lints a push of ${name}`, async (context) => {
      const fixture = await createFixture(context);
      await fixture.commit("feat: initial");
      await fixture.push("main");
      const badSha = await fixture.commit("bad commit message");
      await fixture.commit("feat: on top");
      let localSha = badSha;
      if (tagArgs) {
        await fixture.git("tag", ...tagArgs, "v1.0.0", badSha);
        localSha = await fixture.sha("refs/tags/v1.0.0");
      }

      const result = await fixture.run(`${localRef ?? badSha} ${localSha} ${remoteRef} ${ZERO_SHA}\n`);

      assert.equal(result.status, 1, combinedOutput(result));
      assert.match(result.stdout, /linting 1 commit\b/);
    });
  }

  it("parses a push source that contains spaces", async (context) => {
    const fixture = await createFixture(context);
    const baseSha = await fixture.commit("feat: initial");
    await fixture.push("main");
    const localSha = await fixture.commit("bad commit message");

    // as sent by `git push origin 'HEAD@{0 seconds ago}:main'`
    const result = await fixture.run(`HEAD@{0 seconds ago} ${localSha} refs/heads/main ${baseSha}\n`);

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stdout, /linting 1 commit\b/);
  });

  it("skips notes pushes", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.git("notes", "add", "-m", "a note");
    const notesSha = await fixture.sha("refs/notes/commits");

    const result = await fixture.run(fixture.refUpdate("refs/notes/commits", notesSha, ZERO_SHA));

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /no new commits to lint/);
  });

  it(
    "handles a push larger than the default 1 MiB spawn output buffer",
    {
      timeout: 120_000,
      // commitlint before 21 can't lint this many commits at once: it lints a
      // range's commits concurrently, and its parser re-reads the angular
      // preset's template files for every commit, so Linux runs out of file
      // descriptors (EMFILE). commitlint 21's preset has no template files.
      skip: commitlintMajor < 21 && "commitlint < 21 runs out of file descriptors on 26k commits",
    },
    async (context) => {
      const fixture = await createFixture(context);
      const baseSha = await fixture.commit("feat: initial");
      await fixture.push("main");

      // 26k sha lines from `rev-list` (41 bytes each) exceed spawnSync's 1 MiB
      // default
      const count = 26_000;
      let stream = "";
      for (let index = 1; index <= count; index += 1) {
        const message = `feat: change ${index}\n`;
        stream += `commit refs/heads/main\ncommitter Test <test@example.com> ${index} +0000\n`;
        stream += `data ${Buffer.byteLength(message)}\n${message}`;
        if (index === 1) stream += `from ${baseSha}\n`;
      }
      const imported = await run(gitBinary, ["fast-import", "--quiet", "--force"], {
        cwd: fixture.repo,
        input: stream,
      });
      assert.equal(imported.status, 0, combinedOutput(imported));

      const result = await fixture.run(fixture.refUpdate("refs/heads/main", await fixture.sha("main"), baseSha));

      assert.equal(result.status, 0, combinedOutput(result));
      assert.match(result.stdout, new RegExp(`linting ${count} commits`));
    },
  );

  it("reports warnings when linting commits individually", async (context) => {
    const fixture = await createFixture(context);
    writeFileSync(
      join(fixture.repo, "commitlint.config.mjs"),
      // the stderr line stands in for config noise (e.g. a deprecation notice),
      // which is not a lint result and must not be reported as a warning
      "console.error('config notice');\n" +
        "export default { rules: { 'type-empty': [2, 'never'], 'subject-max-length': [1, 'always', 20] } };\n",
    );
    const baseSha = await fixture.commit("feat: initial");
    await fixture.push("main");
    await fixture.git("checkout", "-b", "feature");
    const warnSha = await fixture.commit("feat: a subject longer than the limit");
    const shortSha = await fixture.commit("feat: short");
    const localSha = await fixture.mergePublished(baseSha);

    const result = await fixture.run(fixture.refUpdate("refs/heads/feature", localSha, ZERO_SHA));

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /linting 3 commits\b/);
    assert.match(result.stdout, new RegExp(`⚠ ${warnSha.slice(0, 7)} `));
    assert.match(result.stdout, /subject-max-length/);
    assert.doesNotMatch(result.stdout, new RegExp(shortSha.slice(0, 7)));
    assert.doesNotMatch(result.stdout, /config notice/);
    assert.match(result.stderr, /config notice/);
  });

  it("lints signed commits when log.showSignature is enabled", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    await fixture.git("config", "log.showSignature", "true");

    // a hand-built commit with an SSH signature header: it can't be verified
    // (no allowed signers), so git prints "No signature" on stdout - without
    // needing ssh-keygen or gpg on the machine
    const tree = await fixture.git("rev-parse", "HEAD^{tree}");
    const parent = await fixture.sha();
    const commit =
      `tree ${tree}\nparent ${parent}\n` +
      "author Test <test@example.com> 1700000000 +0000\n" +
      "committer Test <test@example.com> 1700000000 +0000\n" +
      "gpgsig -----BEGIN SSH SIGNATURE-----\n U1NIU0lH\n -----END SSH SIGNATURE-----\n" +
      "\nfeat: signed\n";
    const created = await run(gitBinary, ["hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd: fixture.repo,
      input: commit,
    });
    const signedSha = created.stdout.trim();
    await fixture.git("update-ref", "refs/heads/main", signedSha);
    assert.match(
      await fixture.git("log", "-1", "--format=%B"),
      /No signature/,
      "fixture must trigger the signature output",
    );

    // a single ref takes the `--from --to` path
    const single = await fixture.run(fixture.refUpdate("refs/heads/main", signedSha, parent));
    assert.equal(single.status, 0, combinedOutput(single));

    // a merge of a published branch forces the per-commit path
    const perCommit = await fixture.run(
      fixture.refUpdate("refs/heads/main", await fixture.mergePublished(parent), parent),
    );
    assert.equal(perCommit.status, 0, combinedOutput(perCommit));
    assert.match(perCommit.stdout, /linting 2 commits\b/);

    // `git -c log.showSignature=true push` passes the setting to the hook in
    // GIT_CONFIG_PARAMETERS, which outranks the config file
    await fixture.git("config", "--unset", "log.showSignature");
    const viaCommandLine = await run(process.execPath, [cliPath], {
      cwd: fixture.repo,
      env: { ...env, GIT_CONFIG_PARAMETERS: "'log.showSignature'='true'" },
      input: fixture.refUpdate("refs/heads/main", signedSha, parent),
    });
    assert.equal(viaCommandLine.status, 0, combinedOutput(viaCommandLine));
  });

  it("passes a commit with an empty message on every lint path", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    const remoteSha = await fixture.sha("origin/main");
    await fixture.git("commit", "--allow-empty", "--allow-empty-message", "-m", "");
    const emptySha = await fixture.sha();

    // a single ref takes the `--from --to` path, where commitlint itself
    // drops blank messages
    const single = await fixture.run(fixture.refUpdate("refs/heads/main", emptySha, remoteSha));
    assert.equal(single.status, 0, combinedOutput(single));

    // a merge of a published branch forces the per-commit path, which must
    // agree
    const perCommit = await fixture.run(
      fixture.refUpdate("refs/heads/main", await fixture.mergePublished(remoteSha), remoteSha),
    );
    assert.equal(perCommit.status, 0, combinedOutput(perCommit));
    assert.match(perCommit.stdout, /linting 2 commits\b/);
    assert.doesNotMatch(combinedOutput(perCommit), /input\] is required/);
  });

  it("lints commits shared between pushed refs once, in a range per ref", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    await fixture.git("checkout", "-b", "feature-a");
    await fixture.commit("bad commit message");
    await fixture.git("checkout", "-b", "feature-b");
    const featureBSha = await fixture.commit("feat: more work");
    await fixture.git("checkout", "-b", "feature-c", "feature-a");
    const featureCSha = await fixture.commit("another bad message");

    // both branches carry the first bad commit, and neither carries all three
    const result = await fixture.run(
      fixture.refUpdate("refs/heads/feature-b", featureBSha, ZERO_SHA) +
        fixture.refUpdate("refs/heads/feature-c", featureCSha, ZERO_SHA),
    );

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stdout, /linting 3 commits\b/);
    // each bad commit is reported once
    assert.equal(combinedOutput(result).match(/type may not be empty/g)?.length, 2, combinedOutput(result));
    // by the range runs, without the per-commit loop's failure headers
    assert.doesNotMatch(result.stderr, /✖ [0-9a-f]{7} /);
  });

  it("lints what no range covers commit by commit", async (context) => {
    const fixture = await createFixture(context);
    const baseSha = await fixture.commit("feat: initial");
    await fixture.push("main");
    await fixture.git("checkout", "-b", "feature-a");
    const rangeSha = await fixture.commit("bad commit message");
    await fixture.git("checkout", "-b", "feature-b", "main");
    const perCommitSha = await fixture.commit("another bad message");
    const mergeSha = await fixture.mergePublished(baseSha);

    // feature-a's commit forms a range, feature-b's merge of a published
    // branch doesn't
    const result = await fixture.run(
      fixture.refUpdate("refs/heads/feature-a", rangeSha, ZERO_SHA) +
        fixture.refUpdate("refs/heads/feature-b", mergeSha, ZERO_SHA),
    );

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stdout, /linting 3 commits\b/);
    assert.equal(combinedOutput(result).match(/type may not be empty/g)?.length, 2, combinedOutput(result));
    assert.doesNotMatch(result.stderr, new RegExp(`✖ ${rangeSha.slice(0, 7)} `));
    assert.match(result.stderr, new RegExp(`✖ ${perCommitSha.slice(0, 7)} another bad message`));
  });

  it("lints only the replacement commits on a force push", async (context) => {
    const fixture = await createFixture(context);
    const baseSha = await fixture.commit("feat: initial");
    await fixture.commit("feat: soon to be rewritten");
    await fixture.push("main");
    const remoteSha = await fixture.sha("origin/main");
    await fixture.git("reset", "--hard", baseSha);
    const localSha = await fixture.commit("feat: rewritten change");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", localSha, remoteSha));

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /linting 1 commit\b/);
  });

  it("lints a force push over a history that shares no commit with it", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    const remoteSha = await fixture.sha("origin/main");
    await fixture.git("checkout", "--orphan", "rewrite");
    await fixture.commit("feat: rewritten root");
    const localSha = await fixture.commit("feat: rewritten change");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", localSha, remoteSha));

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /linting 2 commits\b/);
  });

  it("falls back gracefully when the remote sha is unknown locally", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    const localSha = await fixture.commit("feat: another change");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", localSha, "deadbeef".repeat(5)));

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /linting 1 commit\b/);
  });

  it("lints a new branch as a single commitlint range", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("main");
    await fixture.git("checkout", "-b", "feature");
    await fixture.commit("feat: one");
    const localSha = await fixture.commit("bad commit message");

    const result = await fixture.run(fixture.refUpdate("refs/heads/feature", localSha, ZERO_SHA));

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stdout, /linting 2 commits\b/);
    assert.match(combinedOutput(result), /type may not be empty/);
    // a single range invocation reports through commitlint itself, without the
    // per-commit loop's `✖ <sha> <subject>` failure headers
    assert.doesNotMatch(result.stderr, /✖ [0-9a-f]{7} /);
  });

  it("lints nothing when git runs the hook with nothing to push", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("-u", "main");
    await fixture.commit("bad commit message");

    // git feeds the hook a stdin that closes without a line
    const result = await fixture.run("");

    assert.equal(result.status, 0, combinedOutput(result));
    assert.match(result.stdout, /no ref updates on stdin, nothing to lint/);
  });

  it("does not block an up-to-date push over another branch's commits", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("-u", "main");
    fixture.installHook();
    await fixture.git("checkout", "-b", "wip", "--track", "origin/main");
    await fixture.commit("bad commit message");

    // main is up to date, so git runs the hook with no ref updates
    const upToDate = await fixture.pushThroughHook("main");
    assert.equal(upToDate.status, 0, combinedOutput(upToDate));

    // the hook is live: pushing the bad commit itself is still rejected
    const rejected = await fixture.pushThroughHook("wip");
    assert.notEqual(rejected.status, 0, combinedOutput(rejected));
    assert.match(combinedOutput(rejected), /type may not be empty/);
  });

  it("previews a push through `git push --dry-run`", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("-u", "main");
    fixture.installHook();
    await fixture.commit("feat: good");

    // git runs the hook with the real ref updates, without pushing
    const passed = await fixture.pushThroughHook("--dry-run", "main");
    assert.equal(passed.status, 0, combinedOutput(passed));
    assert.match(combinedOutput(passed), /linting 1 commit\b/);

    await fixture.commit("bad commit message");
    const rejected = await fixture.pushThroughHook("--dry-run", "main");
    assert.notEqual(rejected.status, 0, combinedOutput(rejected));
    assert.match(combinedOutput(rejected), /linting 2 commits\b/);
    assert.match(combinedOutput(rejected), /type may not be empty/);
  });

  it("fails when stdin is held open without input", { timeout: 30_000 }, async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.push("-u", "main");

    const result = await run(process.execPath, [cliPath], { cwd: fixture.repo, keepStdinOpen: true });

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stderr, /timed out waiting for git's pre-push input/);
  });

  it("rejects a sha that is not a full hex object name", async (context) => {
    const fixture = await createFixture(context);
    const localSha = await fixture.commit("bad commit message");

    // shas are passed to git as arguments, where `--all` would be an option
    for (const input of [
      `refs/heads/main --all refs/heads/main ${ZERO_SHA}\n`,
      `refs/heads/main ${localSha} refs/heads/main --all\n`,
      `refs/heads/main ${localSha.slice(0, 7)} refs/heads/main ${ZERO_SHA}\n`,
    ]) {
      const result = await fixture.run(input);

      assert.equal(result.status, 1, combinedOutput(result));
      assert.match(result.stderr, /unexpected pre-push input/);
      assert.doesNotMatch(result.stdout, /linting/);
    }
  });

  it("decodes a multi-byte UTF-8 sequence split across stdin chunks", async (context) => {
    const dir = tempDir(context);
    const line = Buffer.from("bad€input\n", "utf8");

    // split in the middle of the three-byte € sequence
    const result = await run(process.execPath, [cliPath], { cwd: dir, input: [line.subarray(0, 4), line.subarray(4)] });

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stderr, /unexpected pre-push input: "bad€input"/);
  });

  it("ignores merge-style commit messages", async (context) => {
    const fixture = await createFixture(context);
    await fixture.commit("feat: initial");
    await fixture.commit("Merge branch 'feature'");
    const localSha = await fixture.commit("feat: more work");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", localSha, ZERO_SHA));

    assert.equal(result.status, 0, combinedOutput(result));
  });

  it("falls back to the commitlint installed alongside the tool", async (context) => {
    // as with pnpm's auto-installed peer, or `npx -p` and global installs:
    // the project has no commitlint, but this package's location resolves one
    const fixture = await createFixture(context, { commitlint: false });
    await fixture.commit("feat: initial");
    await fixture.push("main");
    const localSha = await fixture.commit("bad commit message");

    const result = await fixture.run(fixture.refUpdate("refs/heads/main", localSha, await fixture.sha("origin/main")));

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(combinedOutput(result), /type may not be empty/);
  });

  it("fails with a helpful error when commitlint is not installed", async (context) => {
    // a copy of the tool installed where no @commitlint/cli is within reach
    const install = join(tempDir(context), "node_modules", "commitlint-pre-push");
    cpSync(join(projectRoot, "lib"), join(install, "lib"), { recursive: true });
    writeFileSync(join(install, "package.json"), '{ "type": "module" }\n');
    // a commitlint on the PATH must not stand in for it
    const fixture = await createFixture(context, { commitlint: false });
    await fixture.commit("feat: initial");

    const result = await run(process.execPath, [join(install, "lib", "cli.js")], {
      cwd: fixture.repo,
      env: { ...env, PATH: `${join(projectRoot, "node_modules", ".bin")}${delimiter}${process.env.PATH}` },
      input: fixture.refUpdate("refs/heads/main", await fixture.sha(), ZERO_SHA),
    });

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stderr, /@commitlint\/cli not found - please install it in the project/);
  });

  it("fails outside a git repository", async (context) => {
    const dir = tempDir(context);

    const result = await runCli(dir, `refs/heads/main ${"a".repeat(40)} refs/heads/main ${ZERO_SHA}\n`);

    assert.equal(result.status, 1, combinedOutput(result));
    assert.match(result.stderr, /commitlint-pre-push:/);
  });
});
