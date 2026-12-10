import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const SHA = /^[0-9a-f]{40}$/i;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export function validateManifest(manifest, repository) {
  if (manifest?.repository !== repository || !Array.isArray(manifest.branches) ||
      manifest.branches.length < 1 || manifest.branches.length > 100) {
    throw Error("MANIFEST_INVALID");
  }
  const seen = new Set();
  for (const item of manifest.branches) {
    if (!BRANCH.test(item.branch) || item.branch === "main" ||
        item.branch.includes("..") || item.branch.includes("//") ||
        item.branch.endsWith("/") || !SHA.test(item.sha) ||
        seen.has(item.branch) || ![undefined, "closed", "ancestor"].includes(item.kind) ||
        (item.kind !== "ancestor" && (!Number.isInteger(item.pr) || item.pr < 1)) ||
        (item.kind === "ancestor" && (item.pr !== undefined ||
          typeof item.reason !== "string" || item.reason.length < 20)) ||
        (item.kind === "closed" && (!Number.isInteger(item.decisionComment) ||
          item.decisionComment < 1 || typeof item.reason !== "string" ||
          item.reason.length < 20)) ||
        (item.replacementPr !== undefined && (!Number.isInteger(item.replacementPr) ||
          item.replacementPr < 1 || item.replacementPr === item.pr))) {
      throw Error("MANIFEST_INVALID");
    }
    seen.add(item.branch);
  }
}

function refPath(branch) {
  return "/git/ref/heads/" + branch.split("/").map(encodeURIComponent).join("/");
}

function requestFor(repository, token, fetcher) {
  const root = "https://api.github.com/repos/" + repository;
  return async (path, allowMissing = false) => {
    const response = await fetcher(root + path, {
      headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw Error("GITHUB_API_UNAVAILABLE");
    return response.json();
  };
}

export async function planCleanup({ manifest, repository, token, fetcher = fetch }) {
  validateManifest(manifest, repository);
  if (typeof token !== "string" || token.length < 20) throw Error("TOKEN_MISSING");
  const request = requestFor(repository, token, fetcher);
  const main = await request("/branches/main");
  const mainSha = main?.commit?.sha;
  if (!SHA.test(mainSha)) throw Error("MAIN_INVALID");
  const eligible = [];
  const absent = [];
  const mergedIntoMain = async (mergeSha, branch) => {
    if (!SHA.test(mergeSha)) throw Error("MERGE_NOT_IN_MAIN: " + branch);
    const comparison = await request("/compare/" + mergeSha + "..." + mainSha);
    if (!["ahead", "identical"].includes(comparison?.status) || comparison.behind_by !== 0) {
      throw Error("MERGE_NOT_IN_MAIN: " + branch);
    }
  };
  const assertNoOpenPr = async (branch) => {
    const open = await request("/pulls?state=open&head=" +
      encodeURIComponent(repository.split("/")[0] + ":" + branch));
    if (!Array.isArray(open) || open.length !== 0) throw Error("OPEN_PR: " + branch);
  };
  for (const item of manifest.branches) {
    const ref = await request(refPath(item.branch), true);
    if (!ref) { absent.push(item.branch); continue; }
    if (ref.ref !== "refs/heads/" + item.branch || ref.object?.sha !== item.sha) {
      throw Error("REF_MOVED: " + item.branch);
    }
    if (item.kind === "ancestor") {
      await mergedIntoMain(item.sha, item.branch);
      await assertNoOpenPr(item.branch);
      eligible.push(item);
      continue;
    }
    const pr = await request("/pulls/" + item.pr);
    if (pr.base?.ref !== "main" || pr.head?.ref !== item.branch ||
        pr.head?.repo?.full_name !== repository || pr.head?.sha !== item.sha) {
      throw Error("PR_NOT_EXACT_MERGED: " + item.branch);
    }
    if (item.kind === "closed") {
      if (pr.state !== "closed" || pr.merged_at || !pr.closed_at) {
        throw Error("PR_NOT_CLOSED: " + item.branch);
      }
      const decision = await request("/issues/comments/" + item.decisionComment);
      if (decision.user?.login !== repository.split("/")[0] ||
          decision.issue_url !== "https://api.github.com/repos/" + repository + "/issues/" + item.pr ||
          typeof decision.body !== "string" || decision.body.length < 40) {
        throw Error("DECISION_INVALID: " + item.branch);
      }
      await assertNoOpenPr(item.branch);
      if (item.replacementPr !== undefined) {
        const replacement = await request("/pulls/" + item.replacementPr);
        if (replacement.state !== "closed" || !replacement.merged_at ||
            replacement.base?.ref !== "main") throw Error("REPLACEMENT_INVALID: " + item.branch);
        await mergedIntoMain(replacement.merge_commit_sha, item.branch);
      }
    } else {
      if (pr.state !== "closed" || !pr.merged_at) {
        throw Error("PR_NOT_EXACT_MERGED: " + item.branch);
      }
      await mergedIntoMain(pr.merge_commit_sha, item.branch);
    }
    eligible.push(item);
  }
  return { mainSha, eligible, absent };
}

export function deleteWithLease({ repository, branch, sha, token, runner = spawnSync }) {
  const basic = Buffer.from("x-access-token:" + token).toString("base64");
  const result = runner("git", [
    "push", "--force-with-lease=refs/heads/" + branch + ":" + sha,
    "https://github.com/" + repository + ".git", ":refs/heads/" + branch,
  ], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: "AUTHORIZATION: basic " + basic },
    encoding: "utf8", stdio: "pipe",
  });
  if (result.status !== 0) throw Error("DELETE_REJECTED: " + branch);
}

export async function applyCleanup({ plan, repository, token, fetcher = fetch,
  deleteRef = deleteWithLease, pause = delay }) {
  const request = requestFor(repository, token, fetcher);
  const main = await request("/branches/main");
  if (main?.commit?.sha !== plan.mainSha) throw Error("MAIN_MOVED");
  const deleted = [];
  for (const item of plan.eligible) {
    const ref = await request(refPath(item.branch), true);
    if (ref?.object?.sha !== item.sha || ref?.ref !== "refs/heads/" + item.branch) {
      throw Error("REF_MOVED: " + item.branch);
    }
    deleteRef({ repository, branch: item.branch, sha: item.sha, token });
    let absent = false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const remaining = await request(refPath(item.branch), true);
      if (!remaining) { absent = true; break; }
      if (remaining.ref !== "refs/heads/" + item.branch || remaining.object?.sha !== item.sha) {
        throw Error("REF_RECREATED: " + item.branch);
      }
      if (attempt < 7) await pause(1000);
    }
    if (!absent) throw Error("DELETE_UNVERIFIED: " + item.branch);
    deleted.push(item.branch);
  }
  return deleted;
}

export async function run(env = process.env, fetcher = fetch, deleteRef = deleteWithLease) {
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_REF !== "refs/heads/main") {
    throw Error("DISPATCH_MAIN_REQUIRED");
  }
  const manifest = JSON.parse(await readFile(
    new URL("../../docs/merged-branch-cleanup-manifest.json", import.meta.url), "utf8"));
  const plan = await planCleanup({ manifest, repository: env.GITHUB_REPOSITORY,
    token: env.GITHUB_TOKEN, fetcher });
  if (env.HOCKER_BRANCH_CLEANUP_APPLY !== "true") {
    return { mode: "dry_run", mainSha: plan.mainSha,
      eligible: plan.eligible.map((item) => item.branch), absent: plan.absent };
  }
  const deleted = await applyCleanup({ plan, repository: env.GITHUB_REPOSITORY,
    token: env.GITHUB_TOKEN, fetcher, deleteRef });
  return { mode: "apply", mainSha: plan.mainSha, deleted, absent: plan.absent };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then((result) => process.stdout.write(JSON.stringify(result) + "\n"))
    .catch((error) => {
      process.stderr.write(String(error?.message || "CLEANUP_FAILED") + "\n");
      process.exitCode = 1;
    });
}
