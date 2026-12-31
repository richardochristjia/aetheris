import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { PullRequest } from "../shared/contracts";
import { findClient } from "./session/client";
import { gitWith } from "./worktrees";

export interface PullInput {
  project: string;
  remote: string;
  /** A branch of `remote` that is at `tip`. */
  branch: string;
  tip: string;
}

const execute = promisify(execFile);
const word = z.string().nullish();
const answers = z.array(
  z.object({
    number: z.number().int().positive(),
    url: z.string().startsWith("https://github.com/"),
    state: z.enum(["OPEN", "CLOSED", "MERGED"]),
    isDraft: z.boolean(),
    headRefOid: z.string(),
    reviewDecision: word,
    // A check run has `status` and `conclusion`, a commit status has `state`.
    statusCheckRollup: z.array(z.object({ status: word, conclusion: word, state: word })).nullish(),
  }),
);

/** `owner/repo` of a remote on github.com itself: no other host, and no SSH alias. */
export function githubRepository(remote: string) {
  let path = /^(?:[\w.-]+@)?github\.com:(?!\/\/)(.+)$/i.exec(remote)?.[1];
  if (!path && URL.canParse(remote)) {
    const { protocol, hostname, pathname } = new URL(remote);
    if ((protocol === "https:" || protocol === "ssh:") && hostname.toLowerCase() === "github.com")
      path = pathname.slice(1);
  }
  return /^([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(path ?? "")?.[1];
}

function checksOf(rollup: z.infer<typeof answers>[number]["statusCheckRollup"]) {
  const results = (rollup ?? []).map(
    ({ state, status, conclusion }) => state ?? (status === "COMPLETED" ? conclusion : "PENDING"),
  );
  if (!results.length) return "none";
  const waiting = (result: unknown) => result === "PENDING" || result === "EXPECTED";
  const passed = (result: unknown) =>
    result === "SUCCESS" || result === "SKIPPED" || result === "NEUTRAL";
  if (results.some((result) => !passed(result) && !waiting(result))) return "failed";
  return results.some(waiting) ? "running" : "passed";
}

const reviews: Record<string, PullRequest["review"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes",
  REVIEW_REQUIRED: "needed",
};

/** The pull request GitHub has for this branch at this commit. Throws when GitHub cannot be asked. */
export async function pullRequest(
  { project, remote, branch, tip }: PullInput,
  signal: AbortSignal,
  find = () => findClient("gh"),
): Promise<PullRequest | undefined> {
  const url = await gitWith({ signal }, project, "remote", "get-url", remote);
  const repository = githubRepository(url);
  const client = repository && (await find());
  if (!client) return;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const { stdout } = await execute(
    client,
    [
      "pr",
      "list",
      // With its host, or `GH_HOST` would send the question elsewhere.
      "-R",
      `github.com/${repository}`,
      "--head",
      branch,
      "--state",
      "all",
      "--json",
      "number,url,state,headRefOid,reviewDecision,statusCheckRollup,isDraft",
    ],
    {
      env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
      signal,
      timeout: 15_000,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const [found] = answers
    .parse(JSON.parse(stdout))
    .filter((pull) => pull.headRefOid === tip)
    .sort((a, b) => Number(b.state === "OPEN") - Number(a.state === "OPEN") || b.number - a.number);
  if (!found) return;
  const review = reviews[found.reviewDecision ?? ""];
  return {
    number: found.number,
    url: found.url,
    state:
      found.state === "MERGED"
        ? "merged"
        : found.state === "CLOSED"
          ? "closed"
          : found.isDraft
            ? "draft"
            : "open",
    checks: checksOf(found.statusCheckRollup),
    ...(review && { review }),
  };
}
