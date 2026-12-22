import { delimiter } from "node:path";
import { currentPath } from "../current-path.ts";
import { answersToPost, findingsToPost, pendingReviewOfOtherCommitNote, pullRequestMovedOnNote, type ConversationComment, type GitHubCliProblem, type PostAs, type PostProgress, type PullRequestRef, type Review, type ReviewAnswer, type ReviewFinding, type SubmittedAs } from "../../shared/review.ts";

const PULL_REQUEST_URL = /^https:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#]\S*)?$/;

export function parsePullRequestUrl(url: string): PullRequestRef {
  const match = PULL_REQUEST_URL.exec(url.trim());
  if (!match) throw new Error(`"${url}" is not a pull request URL like https://github.com/owner/repo/pull/123.`);
  const [, host, owner, repo, number] = match as unknown as [string, string, string, string, string];
  return { url: `https://${host}/${owner}/${repo}/pull/${number}`, host, owner, repo, number: Number(number) };
}

/** Runs `gh` with these arguments, the body (if any) as JSON on its stdin, and returns what it printed, parsed. */
export type GitHubCli = (args: string[], body?: unknown) => Promise<unknown>;

/** Where gh's installers put it, for hosts started without a login shell's PATH. */
const GH_INSTALL_DIRECTORIES = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
const GH_CHECK_TIMEOUT_MS = 10_000;
/** Long enough for a slow GitHub Enterprise, short enough that Post doesn't seem stuck. */
const GH_TIMEOUT_MS = 60_000;

const ghSearchPath = () => [currentPath(), ...GH_INSTALL_DIRECTORIES].filter(Boolean).join(delimiter);

export class GitHubNotAnswering extends Error {
  constructor(timeoutMs: number) {
    super(`GitHub didn't answer within ${timeoutMs / 1000} seconds.`);
  }
}

class NotSent extends Error {
  constructor() {
    super("Not sent, as GitHub had stopped answering.");
  }
}

export const ghCli: GitHubCli = (args, body) => runGh(args, body);

export async function runGh(args: string[], body?: unknown, { searchPath = ghSearchPath(), timeoutMs = GH_TIMEOUT_MS } = {}): Promise<unknown> {
  const executable = Bun.which("gh", { PATH: searchPath });
  if (!executable) throw new Error("The GitHub CLI (gh) is not installed: no gh on PATH or in its usual install directories.");
  const child = Bun.spawn([executable, ...args, ...(body === undefined ? [] : ["--input", "-"])], {
    stdin: body === undefined ? "ignore" : new Blob([JSON.stringify(body)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const answer = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  let waiting: Timer | undefined;
  const noAnswer = new Promise<never>((_, reject) => {
    waiting = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new GitHubNotAnswering(timeoutMs));
    }, timeoutMs);
  });
  const [output, errors, exitCode] = await Promise.race([answer, noAnswer]).finally(() => clearTimeout(waiting));
  if (exitCode !== 0) throw new Error(errors.trim() || output.trim() || `gh exited with ${exitCode}`);
  return output.trim() ? JSON.parse(output) : null;
}

/** Posts with `gh`; once GitHub leaves one call unanswered, those after it fail at once rather than each waiting as long. */
function givingUpOnceUnanswered(gh: GitHubCli): GitHubCli {
  let unanswered = false;
  return async (args, body) => {
    if (unanswered) throw new NotSent();
    try {
      return await gh(args, body);
    } catch (error) {
      unanswered = error instanceof GitHubNotAnswering;
      throw error;
    }
  };
}

/** What keeps gh from posting to this host, if anything; null too when gh takes too long to say. */
export async function gitHubCliProblemOn(host: string, searchPath = ghSearchPath()): Promise<GitHubCliProblem | null> {
  const executable = Bun.which("gh", { PATH: searchPath });
  if (!executable) return "missing";
  // No --active: gh before 2.40 refuses the flag, which would lock Post for people whose posting works.
  const check = Bun.spawn([executable, "auth", "status", "--hostname", host], { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: GH_CHECK_TIMEOUT_MS });
  const exitCode = await check.exited;
  if (check.signalCode) return null;
  return exitCode === 0 ? null : "logged-out";
}

const ADD_REVIEW = `mutation($input: AddPullRequestReviewInput!) { addPullRequestReview(input: $input) { pullRequestReview { id url } } }`;
const ADD_THREAD = `mutation($input: AddPullRequestReviewThreadInput!) { addPullRequestReviewThread(input: $input) { thread { id } } }`;
const ADD_REPLY = `mutation($input: AddPullRequestReviewThreadReplyInput!) { addPullRequestReviewThreadReply(input: $input) { comment { url } } }`;
const SUBMIT_REVIEW = `mutation($input: SubmitPullRequestReviewInput!) { submitPullRequestReview(input: $input) { pullRequestReview { url } } }`;
const RESOLVE_THREAD = `mutation($input: ResolveReviewThreadInput!) { resolveReviewThread(input: $input) { thread { isResolved } } }`;
const PENDING_REVIEW = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviews(states: PENDING, first: 1) { nodes { id url commit { oid } } } } }
}`;
const REVIEW_THREADS = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewThreads(first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id path line originalLine isOutdated isResolved viewerCanResolve
      comments(first: 100) { nodes { databaseId url body createdAt author { login } } } }
  } } }
}`;

interface PullRequestResponse {
  node_id: string;
  state: "open" | "closed";
  head: { sha: string };
}

export interface PullRequestHead {
  headCommit: string;
  open: boolean;
}

export async function pullRequestHead(pr: PullRequestRef, gh: GitHubCli): Promise<PullRequestHead> {
  const { state, head } = (await gh(["api", "--hostname", pr.host, `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`])) as PullRequestResponse;
  return { headCommit: head.sha, open: state === "open" };
}

interface PendingReviewResponse {
  repository: { pullRequest: { reviews: { nodes: { id: string; url: string; commit: { oid: string } | null }[] } } | null } | null;
}

interface GraphQlResponse {
  data?: Record<string, unknown>;
  errors?: { message: string }[];
}

interface ReviewThreadsResponse {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: {
          id: string;
          path: string;
          line: number | null;
          originalLine: number | null;
          isOutdated: boolean;
          isResolved: boolean;
          viewerCanResolve: boolean;
          comments: { nodes: { databaseId: number; url: string; body: string; createdAt: string; author: { login: string } | null }[] };
        }[];
      };
    } | null;
  } | null;
}

/** A conversation on the pull request, with the ids of its comments, which is how the agent may name it. */
export interface PullRequestConversation extends Pick<ReviewAnswer, "threadId" | "path" | "line" | "outdated" | "resolved" | "canResolve" | "comments"> {
  commentIds: number[];
}

export interface PostOutcome {
  reviewUrl: string;
  /** Missing when the review was left pending, as asked or because it could not be submitted. */
  submittedAs?: SubmittedAs;
  submitFailure?: string;
  threadIds: Map<string, string>;
  answerUrls: Map<string, string>;
  resolvedAnswerIds: Set<string>;
  errors: Map<string, string>;
}

/** Incremental state saved alongside a progress update as each GitHub call finishes. */
export interface PostStepUpdate {
  reviewUrl?: string;
  finding?: { id: string; threadId?: string; error?: string };
  answer?: { id: string; url?: string; resolved?: boolean; error?: string };
}

export type OnPostProgress = (progress: PostProgress, update?: PostStepUpdate) => void;

function graphQlOn(host: string, gh: GitHubCli) {
  return async (query: string, variables: object) => {
    const response = (await gh(["api", "--hostname", host, "graphql"], { query, variables })) as GraphQlResponse;
    if (response.errors?.length) throw new Error(response.errors.map(({ message }) => message).join("; "));
    return response.data!;
  };
}

/** Every conversation (review thread) on the pull request, resolved ones too. */
export async function fetchConversations(pr: PullRequestRef, gh: GitHubCli): Promise<PullRequestConversation[]> {
  const graphql = graphQlOn(pr.host, gh);
  const conversations: PullRequestConversation[] = [];
  for (let after: string | null = null, more = true; more; ) {
    const data = (await graphql(REVIEW_THREADS, { owner: pr.owner, repo: pr.repo, number: pr.number, after })) as unknown as ReviewThreadsResponse;
    const threads = data.repository?.pullRequest?.reviewThreads;
    if (!threads) throw new Error(`${pr.url} is not a pull request GitHub knows.`);
    threads.nodes.forEach((thread) =>
      conversations.push({
        threadId: thread.id,
        path: thread.path,
        line: thread.line ?? thread.originalLine,
        outdated: thread.isOutdated,
        resolved: thread.isResolved,
        canResolve: thread.viewerCanResolve,
        comments: thread.comments.nodes.map(({ url, body, createdAt, author }): ConversationComment => ({ author: author?.login ?? "ghost", body, url, createdAt })),
        commentIds: thread.comments.nodes.map(({ databaseId }) => databaseId),
      }),
    );
    ({ hasNextPage: more, endCursor: after } = threads.pageInfo);
  }
  return conversations;
}

const COMMENT_ID = /(?:#discussion_r|\/comments\/|^)(\d+)$/;

/** The conversation the agent named by its thread id, or by the URL or id of one of its comments. */
export function conversationNamed(conversations: PullRequestConversation[], name: string) {
  const trimmed = name.trim();
  const commentId = COMMENT_ID.exec(trimmed)?.[1];
  return conversations.find(({ threadId, commentIds }) => threadId === trimmed || (commentId !== undefined && commentIds.includes(Number(commentId))));
}

function threadInput(reviewId: string, { at, body }: ReviewFinding) {
  const range = at.endLine > at.line ? { startLine: at.line, startSide: "RIGHT" } : {};
  return { pullRequestReviewId: reviewId, path: at.path, line: at.endLine, side: "RIGHT", ...range, body };
}

/** Posting refuses a review of a commit the pull request has moved on from: its comments would land on the wrong lines. */
export class PullRequestMovedOn extends Error {
  constructor(
    review: Review,
    readonly headCommit: string,
  ) {
    super(pullRequestMovedOnNote(review, headCommit));
  }
}

/** Posting refuses to add to the user's pending review when it was started on another commit: its comments would land on that commit's lines. */
export class PendingReviewOfOtherCommit extends Error {
  constructor(
    review: Review,
    readonly pendingReview: { url: string; commit: string },
  ) {
    super(pendingReviewOfOtherCommitNote(review, pendingReview));
  }
}

const SUBMIT_EVENTS: Record<SubmittedAs, string> = { comment: "COMMENT", approve: "APPROVE", "request-changes": "REQUEST_CHANGES" };

const answerPlace = ({ path, line }: ReviewAnswer) => (line === null ? path : `${path}:${line}`);

/**
 * Adds the findings, and the answers as replies, to the user's pending review on the pull request, starting one if they
 * have none, and leaves it pending for the user to submit on GitHub, or submits it as they chose. Conversations the user
 * chose to resolve are resolved right away, which everyone sees. Each comment goes on its own, so one GitHub refuses
 * does not stop the others; but then the review stays pending, since a submitted review can't take that comment later.
 */
export async function postReview(
  review: Review,
  runsGh: GitHubCli,
  postAs: PostAs = "draft",
  body = "",
  onProgress?: OnPostProgress,
): Promise<PostOutcome> {
  const pr = review.pullRequest;
  if (!pr) throw new Error("This review is not of a pull request.");
  const gh = givingUpOnceUnanswered(runsGh);
  const rest = (path: string) => gh(["api", "--hostname", pr.host, `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}${path}`]);
  const graphQl = graphQlOn(pr.host, gh);
  const graphql = (query: string, input: object) => graphQl(query, { input });

  const findings = findingsToPost(review);
  const answers = answersToPost(review);
  const total = findings.length + answers.length;
  let done = 0;
  let failed = 0;
  const failures: unknown[] = [];
  let pendingUpdate: PostStepUpdate | undefined;

  const report = (stage: PostProgress["stage"], current?: { id: string; label: string }) => {
    const progress: PostProgress = {
      stage,
      postAs,
      done,
      total,
      failed,
      ...(current && { currentId: current.id, currentLabel: current.label }),
    };
    const update = pendingUpdate;
    pendingUpdate = undefined;
    onProgress?.(progress, update);
  };

  report("checking");
  const pullRequest = (await rest("")) as PullRequestResponse;
  if (pullRequest.head.sha !== review.headCommit) throw new PullRequestMovedOn(review, pullRequest.head.sha);
  const pending = (await graphQl(PENDING_REVIEW, { owner: pr.owner, repo: pr.repo, number: pr.number })) as unknown as PendingReviewResponse;
  const usersPendingReview = pending.repository?.pullRequest?.reviews.nodes[0];
  if (usersPendingReview?.commit && usersPendingReview.commit.oid !== review.headCommit) {
    throw new PendingReviewOfOtherCommit(review, { url: usersPendingReview.url, commit: usersPendingReview.commit.oid });
  }
  let pendingReview: { id: string; url: string };
  if (usersPendingReview) {
    pendingReview = usersPendingReview;
  } else {
    report("starting");
    pendingReview = ((await graphql(ADD_REVIEW, { pullRequestId: pullRequest.node_id, commitOID: review.headCommit })) as {
      addPullRequestReview: { pullRequestReview: { id: string; url: string } };
    }).addPullRequestReview.pullRequestReview;
  }

  pendingUpdate = { reviewUrl: pendingReview.url };
  const outcome: PostOutcome = { reviewUrl: pendingReview.url, threadIds: new Map(), answerUrls: new Map(), resolvedAnswerIds: new Set(), errors: new Map() };
  for (const finding of findings) {
    report("comment", { id: finding.id, label: finding.title });
    try {
      const data = (await graphql(ADD_THREAD, threadInput(pendingReview.id, finding))) as { addPullRequestReviewThread: { thread: { id: string } } };
      const threadId = data.addPullRequestReviewThread.thread.id;
      outcome.threadIds.set(finding.id, threadId);
      done += 1;
      pendingUpdate = { finding: { id: finding.id, threadId } };
    } catch (error) {
      failures.push(error);
      const message = whyNotPosted(error);
      outcome.errors.set(finding.id, message);
      done += 1;
      failed += 1;
      pendingUpdate = { finding: { id: finding.id, error: message } };
    }
  }
  for (const answer of answers) {
    const label = answerPlace(answer);
    report("reply", { id: answer.id, label });
    let url: string;
    try {
      const reply = { pullRequestReviewId: pendingReview.id, pullRequestReviewThreadId: answer.threadId, body: answer.body };
      const data = (await graphql(ADD_REPLY, reply)) as { addPullRequestReviewThreadReply: { comment: { url: string } } };
      url = data.addPullRequestReviewThreadReply.comment.url;
      outcome.answerUrls.set(answer.id, url);
    } catch (error) {
      failures.push(error);
      const message = whyNotPosted(error);
      outcome.errors.set(answer.id, message);
      done += 1;
      failed += 1;
      pendingUpdate = { answer: { id: answer.id, error: message } };
      continue;
    }
    if (!answer.resolve || answer.resolved) {
      done += 1;
      pendingUpdate = { answer: { id: answer.id, url } };
      continue;
    }
    pendingUpdate = { answer: { id: answer.id, url } };
    report("resolving", { id: answer.id, label });
    try {
      await graphql(RESOLVE_THREAD, { threadId: answer.threadId });
      outcome.resolvedAnswerIds.add(answer.id);
      done += 1;
      pendingUpdate = { answer: { id: answer.id, url, resolved: true } };
    } catch (error) {
      const message = `The answer is on your pending review, but ${error instanceof GitHubNotAnswering ? "the conversation may not be resolved" : "the conversation was not resolved"}: ${errorText(error)}`;
      outcome.errors.set(answer.id, message);
      done += 1;
      failed += 1;
      pendingUpdate = { answer: { id: answer.id, url, error: message } };
    }
  }
  if (postAs !== "draft") {
    const notPosted = [...outcome.errors.keys()].filter((id) => !outcome.answerUrls.has(id));
    if (notPosted.length > 0) {
      const someUnanswered = failures.some((error) => error instanceof GitHubNotAnswering);
      outcome.submitFailure = `${STILL_PENDING} ${
        someUnanswered
          ? "GitHub stopped answering, so some comments may be missing. Look at the pull request before you post them again, or submit it on GitHub."
          : "Some comments didn't go, so the review stays pending: fix or drop them and post again, or submit it on GitHub."
      }`;
    } else {
      report("submitting");
      await submit(pendingReview.id, postAs, body, outcome, graphql);
    }
  }
  return outcome;
}

async function submit(reviewId: string, submitAs: SubmittedAs, body: string, outcome: PostOutcome, graphql: (query: string, input: object) => Promise<Record<string, unknown>>) {
  try {
    const data = (await graphql(SUBMIT_REVIEW, { pullRequestReviewId: reviewId, event: SUBMIT_EVENTS[submitAs], ...(body.trim() && { body: body.trim() }) })) as {
      submitPullRequestReview: { pullRequestReview: { url: string } };
    };
    outcome.reviewUrl = data.submitPullRequestReview.pullRequestReview.url;
    outcome.submittedAs = submitAs;
  } catch (error) {
    outcome.submitFailure =
      error instanceof GitHubNotAnswering
        ? `${error.message} The review may be submitted or still pending: look at the pull request before you post again.`
        : `${STILL_PENDING} ${errorText(error)}`;
  }
}

const STILL_PENDING = "The review is still pending, not submitted:";

/** A comment GitHub never answered may be on the pull request, so it isn't called refused. */
function whyNotPosted(error: unknown): string {
  if (error instanceof GitHubNotAnswering) return `${error.message} It may have arrived all the same: look at the pull request before you post it again.`;
  return error instanceof NotSent ? error.message : `GitHub refused it: ${errorText(error)}`;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
