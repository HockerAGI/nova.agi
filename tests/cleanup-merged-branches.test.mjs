import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateManifest, planCleanup, applyCleanup, deleteWithLease, run } from
  "../scripts/ops/cleanup-merged-branches.mjs";

const repository = "HockerAGI/test-repo";
const sha = "a".repeat(40);
const mergeSha = "b".repeat(40);
const mainSha = "c".repeat(40);
const token = "x".repeat(32);
const entry = { branch: "fix/test", sha, pr: 12 };
const manifest = { repository, branches: [entry] };
const response = (body, status = 200) => ({
  status, ok: status >= 200 && status < 300, async json() { return body; },
});

function fixture({ refSha = sha, merged = true, comparison = "ahead" } = {}) {
  let current = refSha;
  const calls = [];
  const fetcher = async (url, options) => {
    assert.equal(options?.headers?.Authorization, "Bearer " + token);
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith("/branches/main")) return response({ commit: { sha: mainSha } });
    if (path.endsWith("/git/ref/heads/fix/test")) {
      return current ? response({ ref: "refs/heads/fix/test", object: { sha: current } }) :
        response({}, 404);
    }
    if (path.endsWith("/pulls/12")) return response({
      state: "closed", merged_at: merged ? "2026-12-01T00:00:00Z" : null,
      closed_at: "2026-12-01T00:00:00Z",
      merge_commit_sha: mergeSha,
      base: { ref: "main" }, head: { ref: entry.branch, sha, repo: { full_name: repository } },
    });
    if (path.endsWith("/compare/" + mergeSha + "..." + mainSha)) {
      return response({ status: comparison, behind_by: comparison === "ahead" ? 0 : 1 });
    }
    throw Error("unexpected URL: " + path);
  };
  return { fetcher, calls, setRef(value) { current = value; } };
}

test("manifest is scoped, bounded and cannot name main or duplicate a branch", () => {
  assert.doesNotThrow(() => validateManifest(manifest, repository));
  assert.throws(() => validateManifest(manifest, "Other/repo"), /MANIFEST_INVALID/);
  assert.throws(() => validateManifest({ repository, branches: [entry, entry] }, repository),
    /MANIFEST_INVALID/);
  assert.throws(() => validateManifest({ repository,
    branches: [{ ...entry, branch: "main" }] }, repository), /MANIFEST_INVALID/);
  assert.throws(() => validateManifest({ repository,
    branches: [{ ...entry, branch: "../main" }] }, repository), /MANIFEST_INVALID/);
});

test("plans only exact merged PR heads already contained in main", async () => {
  const f = fixture();
  const plan = await planCleanup({ manifest, repository, token, fetcher: f.fetcher });
  assert.deepEqual(plan.eligible, [entry]);
  assert.equal(plan.mainSha, mainSha);
  assert.deepEqual(plan.absent, []);
  assert.equal(f.calls.length, 4);
});

test("moved refs, unmerged PRs and divergent main fail before any delete", async () => {
  for (const options of [{ refSha: "d".repeat(40) }, { merged: false },
    { comparison: "diverged" }]) {
    const f = fixture(options);
    await assert.rejects(() => planCleanup({ manifest, repository, token,
      fetcher: f.fetcher }), /REF_MOVED|PR_NOT_EXACT_MERGED|MERGE_NOT_IN_MAIN/);
  }
});

test("closed PR requires its Owner decision and no open PR for the ref", async () => {
  const retired = { ...entry, kind: "closed", decisionComment: 123,
    reason: "Owner closed this obsolete proposal." };
  const f = fixture({ merged: false });
  const fetcher = async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/issues/comments/123")) return response({
      user: { login: "HockerAGI" },
      issue_url: "https://api.github.com/repos/HockerAGI/test-repo/issues/12",
      body: "Owner decision: this proposal is closed and its branch can be retired.",
    });
    if (path.endsWith("/issues/comments/124")) return response({}, 404);
    if (path.endsWith("/pulls")) return response([]);
    return f.fetcher(url, options);
  };
  const plan = await planCleanup({ manifest: { repository, branches: [retired] },
    repository, token, fetcher });
  assert.deepEqual(plan.eligible, [retired]);
  await assert.rejects(() => planCleanup({ manifest: { repository,
    branches: [{ ...retired, decisionComment: 124 }] }, repository, token, fetcher }),
  /GITHUB_API_UNAVAILABLE|DECISION_INVALID/);
});

test("closed PR is blocked by an open PR or an unmerged replacement", async () => {
  const retired = { ...entry, kind: "closed", decisionComment: 123,
    replacementPr: 13, reason: "Superseded by a validated replacement PR." };
  const f = fixture({ merged: false });
  let open = true;
  const fetcher = async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/issues/comments/123")) return response({
      user: { login: "HockerAGI" },
      issue_url: "https://api.github.com/repos/HockerAGI/test-repo/issues/12",
      body: "Owner decision: this branch is superseded by another reviewed PR.",
    });
    if (path.endsWith("/pulls")) return response(open ? [{ number: 99 }] : []);
    if (path.endsWith("/pulls/13")) return response({ state: "closed", merged_at: null,
      base: { ref: "main" } });
    return f.fetcher(url, options);
  };
  const args = { manifest: { repository, branches: [retired] }, repository, token, fetcher };
  await assert.rejects(() => planCleanup(args), /OPEN_PR/);
  open = false;
  await assert.rejects(() => planCleanup(args), /REPLACEMENT_INVALID/);
});

test("ancestor refs require exact containment in main and no open PR", async () => {
  const ancestor = { branch: entry.branch, sha, kind: "ancestor",
    reason: "All commits in this branch are contained in main." };
  const f = fixture();
  let status = "ahead";
  let open = false;
  const fetcher = async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/compare/" + sha + "..." + mainSha)) {
      return response({ status, behind_by: status === "ahead" ? 0 : 1 });
    }
    if (path.endsWith("/pulls")) return response(open ? [{ number: 99 }] : []);
    return f.fetcher(url, options);
  };
  const args = { manifest: { repository, branches: [ancestor] }, repository, token, fetcher };
  assert.deepEqual((await planCleanup(args)).eligible, [ancestor]);
  status = "diverged";
  await assert.rejects(() => planCleanup(args), /MERGE_NOT_IN_MAIN/);
  status = "ahead";
  open = true;
  await assert.rejects(() => planCleanup(args), /OPEN_PR/);
});

test("apply retries stale post-delete reads but still fails closed", async () => {
  const f = fixture();
  const plan = await planCleanup({ manifest, repository, token, fetcher: f.fetcher });
  let deleted = false;
  let stale = 0;
  let waits = 0;
  const fetcher = async (url, options) => {
    if (deleted && new URL(url).pathname.endsWith("/git/ref/heads/fix/test") && stale++ < 2) {
      return response({ ref: "refs/heads/fix/test", object: { sha } });
    }
    return f.fetcher(url, options);
  };
  assert.deepEqual(await applyCleanup({ plan, repository, token, fetcher,
    deleteRef() { deleted = true; f.setRef(null); },
    pause: async () => { waits += 1; } }), [entry.branch]);
  assert.equal(waits, 2);
  f.setRef(sha);
  await assert.rejects(() => applyCleanup({ plan, repository, token, fetcher: f.fetcher,
    deleteRef() {}, pause: async () => {} }), /DELETE_UNVERIFIED/);
});

test("apply rechecks the ref and uses an exact-SHA lease", async () => {
  const f = fixture();
  const plan = await planCleanup({ manifest, repository, token, fetcher: f.fetcher });
  const deleted = await applyCleanup({ plan, repository, token, fetcher: f.fetcher,
    deleteRef(args) {
      assert.deepEqual(args, { repository, branch: entry.branch, sha, token });
      f.setRef(null);
    } });
  assert.deepEqual(deleted, [entry.branch]);
  f.setRef("d".repeat(40));
  await assert.rejects(() => applyCleanup({ plan, repository, token, fetcher: f.fetcher,
    deleteRef() { throw Error("must not delete"); } }), /REF_MOVED/);
});

test("git deletion carries the token only in process environment, never in URL or args", () => {
  deleteWithLease({ repository, branch: entry.branch, sha, token,
    runner(command, args, options) {
      assert.equal(command, "git");
      assert.ok(args.includes("--force-with-lease=refs/heads/fix/test:" + sha));
      assert.equal(args.some((arg) => arg.includes(token)), false);
      assert.equal(options.env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
      assert.ok(options.env.GIT_CONFIG_VALUE_0.startsWith("AUTHORIZATION: basic "));
      return { status: 0 };
    } });
});

test("manual main dispatch defaults to no deletes", async () => {
  const actual = JSON.parse(readFileSync(new URL("../docs/merged-branch-cleanup-manifest.json",
    import.meta.url), "utf8"));
  assert.doesNotThrow(() => validateManifest(actual, actual.repository));
  let deletes = 0;
  const result = await run({ GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: actual.repository,
    GITHUB_TOKEN: token }, async (url) => {
    if (new URL(url).pathname.endsWith("/branches/main")) {
      return response({ commit: { sha: mainSha } });
    }
    return response({}, 404);
  }, () => { deletes += 1; });
  assert.equal(result.mode, "dry_run");
  assert.equal(deletes, 0);
  assert.equal(result.absent.length, actual.branches.length);
  await assert.rejects(() => run({ GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main" }), /DISPATCH_MAIN_REQUIRED/);
});
