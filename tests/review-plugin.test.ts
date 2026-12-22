import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeReviewPlugin } from "../host.ts";
import type { CanvasHost } from "../mirador/api.ts";
import type { GitHubCli } from "../host/review/github.ts";
import { carriesLineComments, postAsNeedsBody, postAsOf, postBodyOf, verdictInBrief, verdictReason, type Review, type ReviewAnswer, type ReviewFinding, type Tour } from "../shared/review.ts";
import type { PlaceInWalkthrough } from "../shared/walkthrough-actions.ts";
import { gitRepository, reviewRequest } from "./review-repository.ts";

/** Mirador's checkout, whose host code the tests run the plugin in; by default it sits next to this one. */
const miradorDir = process.env.MIRADOR_DIR ?? join(import.meta.dir, "..", "..", "visualized-claude-sessions");
type Mirador = {
  host: typeof import("../../visualized-claude-sessions/tests/canvas-plugin-host.ts");
  harnesses: typeof import("../../visualized-claude-sessions/host/acp/harnesses.ts");
  guidance: typeof import("../../visualized-claude-sessions/host/canvas/guidance.ts");
};
const { canvasPluginHost, storeWithConversation } = (await import(join(miradorDir, "tests", "canvas-plugin-host.ts"))) as Mirador["host"];
const { claudeSessionMeta } = (await import(join(miradorDir, "host", "acp", "harnesses.ts"))) as Mirador["harnesses"];
const { canvasInstructions, canvasUseGuidance } = (await import(join(miradorDir, "host", "canvas", "guidance.ts"))) as Mirador["guidance"];
type Store = ReturnType<typeof storeWithConversation>;
type PluginCanvasItem = ReturnType<Store["listCanvasItems"]>[number] & { kind: "plugin" };
type CanvasItem = ReturnType<Store["listCanvasItems"]>[number];

/** A plugins folder holding this checkout, built, as Mirador installs it. */
function pluginsFolderWithThisPlugin() {
  const folder = join(mkdtempSync(join(tmpdir(), "mirador-review-")), "plugins");
  mkdirSync(folder);
  symlinkSync(join(import.meta.dir, ".."), join(folder, "review"));
  return folder;
}

const NO_GH: GitHubCli = async () => {
  throw new Error("No gh in this test.");
};

/** Mirador with this plugin, whose tools the agent runs through use_tool, as they are not in its tool list. */
async function setUp(store?: Store, gh = NO_GH) {
  const mirador = await canvasPluginHost(pluginsFolderWithThisPlugin(), store, { review: codeReviewPlugin(gh) as CanvasHost });
  const toolNames = async () => ((await mirador.mcpRequest("tools/list", {})).tools as { name: string }[]).map(({ name }) => name);
  const callTool = (tool: string, input: object) => mirador.callTool("use_tool", { tool, input });
  const described = async (tool: string) => (await mirador.callTool("use_tool", { tool })).text;
  return { ...mirador, toolNames, callTool, described };
}

const inputSchemaIn = (description: string) => JSON.parse(description.slice(description.indexOf("Input schema:\n") + "Input schema:\n".length, description.lastIndexOf("}") + 1));

const place = (tab: PlaceInWalkthrough["tab"]): PlaceInWalkthrough => ({ tab, stepIndex: 1, path: null, hunkIndex: 0, findingId: null, answerId: null, scrolled: {} });

describe("the review plugin: tours", () => {
  test("the tour tool runs through use_tool, pre-allowed, with its lines of guidance", async () => {
    const { plugins, toolNames, described } = await setUp();
    expect(await toolNames()).not.toContain("tour");
    expect(await described("tour")).toStartWith("Code review · tour\n");
    expect(claudeSessionMeta("often", { canvasPlugins: plugins.guidance }).claudeCode.options.allowedTools).toContain("mcp__canvas__use_tool");
    expect(canvasInstructions("http://127.0.0.1:4601", plugins.guidance)).toContain("\n- tour: when you explain how code works");
    expect(canvasUseGuidance(plugins.guidance)).toContain("\n- tour: explaining how code works,");
  });

  test("a tour is the plugin's item, and files read as they were when the tour was published, including unmodified ones", async () => {
    const { callTool, items, plugins } = await setUp();
    const { directory } = gitRepository();
    writeFileSync(join(directory, "helper.ts"), "export function load() {\n  return 1;\n}\n");
    const runGit = (...args: string[]) =>
      Bun.spawnSync(["git", "-C", directory, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args]);
    runGit("add", "helper.ts");
    runGit("commit", "-q", "-m", "add helper");
    writeFileSync(join(directory, "service.ts"), 'import { load } from "./helper.ts";\nexport function serve() {\n  return load() + 2;\n}\n');

    const shown = await callTool("tour", { title: "Serve", folder: directory, since: "main", summary: "Adds two.", flow: [{ title: "Entry", at: "service.ts:3", say: "Adds." }] });
    writeFileSync(join(directory, "service.ts"), "changed again\n");
    writeFileSync(join(directory, "helper.ts"), "rewritten later\n");

    const [tour] = items();
    expect(shown).toEqual({ text: `Shown to the user as tour ${tour!.id}: 1 flow steps, 2 files changed since main.`, isError: false });
    expect(tour).toMatchObject({ kind: "plugin", plugin: "review", type: "tour", icon: "↯", placement: "page", title: "Serve" });
    expect((tour!.data as Tour).files.map(({ path }) => path)).toEqual(["helper.ts", "service.ts"]);
    expect(await plugins.act(tour!.id, { kind: "read-file", path: "service.ts" })).toEqual([
      'import { load } from "./helper.ts";',
      "export function serve() {",
      "  return load() + 2;",
      "}",
    ]);
    expect(await plugins.act(tour!.id, { kind: "read-file", path: "helper.ts" })).toEqual(["export function load() {", "  return 1;", "}"]);
    expect(await plugins.act(tour!.id, { kind: "resolve-symbol", path: "service.ts", line: 3, column: 10 })).toMatchObject({
      symbol: "load",
      targets: [{ path: "helper.ts", line: 1 }],
    });
    await expect(plugins.act(tour!.id, { kind: "read-file", path: "other.ts" })).rejects.toThrow("other.ts is not a file in");
    await expect(plugins.act(tour!.id, { kind: "read-file", path: "../outside.ts" })).rejects.toThrow("../outside.ts is outside");
  });

  test("wrong anchors all go back to the agent, and nothing is shown", async () => {
    const { callTool, items } = await setUp();
    const { directory } = gitRepository();
    const refused = await callTool("tour", { title: "Nowhere", folder: directory, summary: "?", flow: [{ title: "Nowhere", at: "service.ts:99", say: "?" }] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("The tour was not shown.");
    expect(refused.text).toContain("service.ts:99 is outside the file");
    expect(items()).toEqual([]);
  });

  test("the view's pane shares and the place left in each tour are kept", async () => {
    const { callTool, plugins, items } = await setUp();
    const { directory } = gitRepository();
    const tour = { title: "Serve", folder: directory, summary: "s", flow: [{ title: "Entry", at: "service.ts:2", say: "Adds." }] };
    await callTool("tour", tour);
    await callTool("tour", tour);
    const [first, second] = items();
    expect(await plugins.act(first!.id, { kind: "recall" })).toEqual({ paneShares: null, place: null });

    await plugins.act(first!.id, { kind: "remember-pane-shares", shares: { listShare: 0.3, bandShare: 0.4, stackedListShare: 0.35 } });
    await plugins.act(first!.id, { kind: "leave-place", place: place("flow") });
    await plugins.act(second!.id, { kind: "leave-place", place: place("files") });
    expect(await plugins.act(first!.id, { kind: "recall" })).toEqual({ paneShares: { listShare: 0.3, bandShare: 0.4, stackedListShare: 0.35 }, place: place("flow") });
    expect(await plugins.act(second!.id, { kind: "recall" })).toMatchObject({ place: { tab: "files" } });

  });
});

describe("a review's verdict in brief, as the canvas bar shows it", () => {
  test("is its first words, before the reason after a colon or a dash", () => {
    expect(verdictInBrief('Request changes: "Not recommended" is read as the recommended option.')).toBe("Request changes");
    expect(verdictInBrief("Approve — a small, correct CSS fix.")).toBe("Approve");
    expect(verdictInBrief("Approve.")).toBe("Approve.");
    expect(verdictInBrief(": nothing before the colon")).toBe(": nothing before the colon");
  });
});

describe("how a review is posted, until the user chooses", () => {
  test("is what the verdict's first words say, else a draft; the summary is the verdict's reason", () => {
    expect(postAsOf({ verdict: "Request changes: the fallback skips auth." })).toBe("request-changes");
    expect(postAsOf({ verdict: "Approve with nits — two names." })).toBe("approve");
    expect(postAsOf({ verdict: "Needs a closer look: the cache." })).toBe("draft");
    expect(postAsOf({ verdict: "Approve.", postAs: "comment" })).toBe("comment");
    expect(verdictReason("Request changes: the fallback skips auth.")).toBe("the fallback skips auth.");
    expect(verdictReason("Approve — a small, correct CSS fix.")).toBe("a small, correct CSS fix.");
    expect(verdictReason("Approve.")).toBe("");
    expect(postBodyOf({ verdict: "Approve: fine.", postBody: "" })).toBe("");
    expect(postBodyOf({ verdict: "Approve: fine." })).toBe("fine.");
  });

  test("needs a summary for a comment or a request for changes only without line comments", () => {
    expect(postAsNeedsBody("request-changes", false)).toBe(true);
    expect(postAsNeedsBody("comment", false)).toBe(true);
    expect(postAsNeedsBody("request-changes", true)).toBe(false);
    expect(postAsNeedsBody("comment", true)).toBe(false);
    expect(postAsNeedsBody("approve", false)).toBe(false);
    expect(postAsNeedsBody("draft", false)).toBe(false);
  });
});

const findingOnLine = (line: number, finding: Partial<ReviewFinding> = {}) =>
  ({ id: `finding-${line}`, at: { path: "a.ts", line, endLine: line }, decision: "keep", ...finding }) as ReviewFinding;
const keptAnswer = (answer: Partial<ReviewAnswer> = {}) => ({ id: "answer-1", threadId: "PRRT_1", decision: "keep", ...answer }) as ReviewAnswer;
const reviewOfLineOne = (review: Partial<Review>) =>
  ({
    files: [{ path: "a.ts", hunks: [{ header: "@@ -0,0 +1 @@", newStart: 1, rows: [{ kind: "added", oldLine: null, newLine: 1, text: "x" }] }] }],
    findings: [],
    pendingReviewUrl: null,
    ...review,
  }) as Review;

describe("whether the review a post submits carries line comments", () => {
  test("it does with a kept finding on the diff's lines or a kept answer, not with a dropped one or one outside the diff", () => {
    expect(carriesLineComments(reviewOfLineOne({ findings: [findingOnLine(1)] }))).toBe(true);
    expect(carriesLineComments(reviewOfLineOne({ answers: [keptAnswer()] }))).toBe(true);
    expect(carriesLineComments(reviewOfLineOne({ findings: [findingOnLine(5)] }))).toBe(false);
    expect(carriesLineComments(reviewOfLineOne({ findings: [findingOnLine(1, { decision: "drop" })], answers: [keptAnswer({ decision: "drop" })] }))).toBe(false);
  });

  test("earlier posts count while their review is pending, not once it is submitted, nor when they came over from an earlier round", () => {
    const postedFinding = findingOnLine(1, { postedAs: { threadId: "PRRT_9" } });
    const postedAnswer = keptAnswer({ postedAs: { url: "https://github.com/team/shop/pull/7#discussion_r1" } });
    const pendingUrl = "https://github.com/team/shop/pull/7#pullrequestreview-1";
    expect(carriesLineComments(reviewOfLineOne({ findings: [postedFinding], pendingReviewUrl: pendingUrl }))).toBe(true);
    expect(carriesLineComments(reviewOfLineOne({ answers: [postedAnswer], pendingReviewUrl: pendingUrl }))).toBe(true);
    expect(carriesLineComments(reviewOfLineOne({ findings: [postedFinding], answers: [postedAnswer], pendingReviewUrl: pendingUrl, submittedAs: "comment" }))).toBe(false);
    expect(carriesLineComments(reviewOfLineOne({ findings: [postedFinding], answers: [postedAnswer] }))).toBe(false);
  });
});

/** A review the plugin published in c1, as its item. */
function savedReview(store: Store, review: Partial<Review>, id = "r1") {
  const item: PluginCanvasItem = { id, conversationId: "c1", kind: "plugin", plugin: "review", type: "review", icon: "⇄", placement: "page", title: "PR", data: review, status: "shown", createdAt: 1 };
  store.saveCanvasItem(item);
  return item;
}

const reviewOf = (item: CanvasItem | undefined) => (item as PluginCanvasItem | undefined)?.data as Review | undefined;

describe("the review plugin: reviews", () => {
  test("update_review describes a finding's fields once, in addFindings, and its rule on earlier versions once, in its description", async () => {
    const { described } = await setUp();
    const updateReview = await described("update_review");
    const { findings, addFindings } = inputSchemaIn(updateReview).properties;
    expect(addFindings.items.properties.severity.description).toStartWith("blocker: must change before merging");
    expect(Object.entries(findings.items.properties).filter(([, field]) => (field as { description?: string }).description).map(([name]) => name)).toEqual(["id"]);
    expect(updateReview.match(/never sees earlier versions|never an earlier version/g)).toHaveLength(1);
  });

  test("review and update_review run through use_tool, pre-allowed, with their lines of guidance after ask's", async () => {
    const { plugins, toolNames, described } = await setUp();
    for (const name of ["review", "update_review"]) {
      expect(await toolNames()).not.toContain(name);
      expect(await described(name)).toStartWith(`Code review · ${name}\n`);
    }
    expect(claudeSessionMeta("often", { canvasPlugins: plugins.guidance }).claudeCode.options.allowedTools).toContain("mcp__canvas__use_tool");
    expect(canvasInstructions("http://127.0.0.1:4601", plugins.guidance)).toContain(
      "More canvas tools:\n- review: when you review code changes (a pull request or a branch),",
    );
    expect(canvasInstructions("http://127.0.0.1:4601", plugins.guidance)).toContain("unless the code under review changed.\n- tour: when you explain how code works");
  });

  test("a review is the plugin's item that opens with room, its verdict its outcome, and the agent hears the ids to change it by", async () => {
    const { callTool, items, plugins } = await setUp();
    const { directory } = gitRepository();
    const shown = await callTool("review", reviewRequest(directory));
    const [review] = items();
    expect(review).toMatchObject({ plugin: "review", type: "review", icon: "⇄", placement: "page", title: "Serve one more", outcome: "Approve.", opensWithRoom: true, roomSetting: "open-reviews" });
    expect(shown).toEqual({
      text: `Shown to the user as review ${review!.id}: 1 changed files, 1 flow steps and 1 findings. To change parts of it later, call update_review with these ids: finding-1 "Magic number" at service.ts:2.`,
      isError: false,
    });
    expect(await plugins.act(review!.id, { kind: "read-file", path: "service.ts" })).toContain("export function serve() {");
    expect(await plugins.act(review!.id, { kind: "check-github-cli" })).toBeNull();
  });

  test("a finding the user rewords remembers what the agent wrote, however often the user rewords it", async () => {
    const { store, plugins } = await setUp();
    savedReview(store, { findings: [{ id: "finding-1", body: "The agent's words.", decision: "keep" } as ReviewFinding] });
    await plugins.act("r1", { kind: "update-finding", findingId: "finding-1", body: " The user's words. " });
    await plugins.act("r1", { kind: "update-finding", findingId: "finding-1", body: "The user's second words." });
    await plugins.act("r1", { kind: "update-finding", findingId: "finding-1", decision: "drop" });
    expect(reviewOf(store.findCanvasItem("r1"))!.findings[0]).toMatchObject({ body: "The user's second words.", agentBody: "The agent's words.", decision: "drop" });
    expect(store.findCanvasItem("r1")).not.toHaveProperty("agentEditedAt");
  });

  test("a review a stopped host left posting is listed as not posting, with no stale progress, and counts as changed", async () => {
    const { store, plugins } = await setUp();
    const item = savedReview(store, {
      findings: [],
      posting: true,
      postProgress: { stage: "comment", postAs: "draft", done: 1, total: 2, failed: 0, currentId: "finding-2", currentLabel: "Second" },
    });
    setSystemTime(new Date(5_000));
    const listed = plugins.listed(item);
    expect(listed).toMatchObject({ data: { posting: false }, updatedAt: 5_000 });
    expect((listed.data as Review).postProgress).toBeUndefined();
    setSystemTime();
  });

  test("an answer the user rewords or marks to resolve remembers it, unless GitHub would not let them resolve it", async () => {
    const { store, plugins } = await setUp();
    const answer = (id: string, canResolve: boolean) => ({ id, body: "The agent's words.", decision: "keep", resolve: false, canResolve }) as ReviewAnswer;
    savedReview(store, { findings: [], answers: [answer("answer-1", true), answer("answer-2", false)] });
    await plugins.act("r1", { kind: "update-answer", answerId: "answer-1", body: "The user's words.", resolve: true });
    expect(reviewOf(store.findCanvasItem("r1"))!.answers![0]).toMatchObject({ body: "The user's words.", agentBody: "The agent's words.", resolve: true });
    await expect(plugins.act("r1", { kind: "update-answer", answerId: "answer-2", resolve: true })).rejects.toThrow("does not let you resolve");
  });

  test("a tour takes none of a review's actions", async () => {
    const { callTool, items, plugins } = await setUp();
    const { directory } = gitRepository();
    await callTool("tour", { title: "Serve", folder: directory, summary: "s", flow: [{ title: "Entry", at: "service.ts:2", say: "Adds." }] });
    await expect(plugins.act(items()[0]!.id, { kind: "post" })).rejects.toThrow("Only a review takes that action.");
  });

  test("the agent's edit changes the newest review in its own canvas item, names what changed, and keeps a choice the user made meanwhile", async () => {
    const { callTool, items, plugins } = await setUp();
    const { directory } = gitRepository();
    const findings = [
      { severity: "nit" as const, checked: "confirmed" as const, at: "service.ts:2", title: "Magic number", body: "Name the 1?" },
      { severity: "issue" as const, checked: "plausible" as const, at: "service.ts:5-7", title: "Unused", body: "Is load() still needed?" },
    ];
    await callTool("review", reviewRequest(directory, { findings }));
    await callTool("review", reviewRequest(directory, { findings }));
    const newest = items()[1]!;

    const editing = callTool("update_review", { findings: [{ id: "finding-1", body: "Name it." }] });
    await plugins.act(newest.id, { kind: "update-finding", findingId: "finding-2", decision: "drop" });
    expect((await editing).text).toBe(`In review ${newest.id}, updated finding-1 in place; the user sees the change where they are in the review.`);

    expect(items()).toHaveLength(2);
    const edited = items()[1]!;
    expect(reviewOf(edited)!.findings.map(({ id, body, decision }) => [id, body, decision])).toEqual([
      ["finding-1", "Name it.", "keep"],
      ["finding-2", "Is load() still needed?", "drop"],
    ]);
    expect(reviewOf(edited)!.agentEdit).toEqual({ at: expect.any(Number), parts: ["finding-1"] });
    expect(edited.agentEditedAt).toEqual(expect.any(Number));
  });

  test("the agent's edit of the newest review, when a newer one comes while git is read, changes neither and names the one the user sees now", async () => {
    const { store, callTool, items } = await setUp();
    const { directory } = gitRepository();
    await callTool("review", reviewRequest(directory));
    const [older] = items();

    const editing = callTool("update_review", { findings: [{ id: "finding-1", at: "service.ts:2", body: "Name it." }] });
    // The edit picks its review at once, then reads git, which takes longer than a turn of the event loop.
    await new Promise((resolve) => setImmediate(resolve));
    const newer = { ...older!, id: "newer", createdAt: older!.createdAt + 1 };
    store.saveCanvasItem(newer);

    expect(await editing).toEqual({
      text: "The review was not changed. Fix these and call update_review again:\n- review newer was published while this change was made, and the user sees it now; change it by the ids the review tool reported for it.",
      isError: true,
    });
    expect(items().map(({ id }) => id)).toEqual([older!.id, "newer"]);
    expect(items()[0]).toEqual(older!);
    expect(items()[1]).toEqual(newer);
  });

  test("the agent's edit names a review this conversation does not have", async () => {
    const { callTool } = await setUp();
    expect(await callTool("update_review", { summary: "?" })).toEqual({
      text: "The review was not changed. Fix these and call update_review again:\n- This conversation has no review to change; publish one with the review tool.",
      isError: true,
    });
    expect((await callTool("update_review", { review: "r9", summary: "?" })).text).toContain("- review: r9 is not a review in this conversation.");
  });

  /** GitHub, with the pull request's head, and the commit of the user's pending review if they have one, where the test puts them; every comment taken. */
  function movingPullRequest() {
    const pullRequest = {
      head: "",
      state: "open" as "open" | "closed",
      headAsks: 0,
      pendingReviewCommit: null as string | null,
      unreachable: false,
      answered: Promise.resolve(),
      threadsAdded: 0,
      submitted: [] as { event: string; body?: string }[],
      refuseSubmit: null as string | null,
    };
    const gh: GitHubCli = async (args, body: any) => {
      await pullRequest.answered;
      if (pullRequest.unreachable) throw new Error("error connecting to api.github.com");
      if (args[3] === "repos/team/shop/pulls/7") {
        pullRequest.headAsks++;
        return { node_id: "PR_7", state: pullRequest.state, head: { sha: pullRequest.head } };
      }
      if (body.query.includes("states: PENDING")) {
        const nodes = pullRequest.pendingReviewCommit === null ? [] : [{ id: "PRR_1", url: "https://github.com/review/1", commit: { oid: pullRequest.pendingReviewCommit } }];
        return { data: { repository: { pullRequest: { reviews: { nodes } } } } };
      }
      if (body.query.includes("addPullRequestReview(")) return { data: { addPullRequestReview: { pullRequestReview: { id: "PRR_2", url: "https://github.com/review/2" } } } };
      if (body.query.includes("submitPullRequestReview(")) {
        if (pullRequest.refuseSubmit) return { errors: [{ message: pullRequest.refuseSubmit }] };
        const { event, body: summary } = body.variables.input;
        pullRequest.submitted.push({ event, ...(summary && { body: summary }) });
        return { data: { submitPullRequestReview: { pullRequestReview: { url: "https://github.com/review/2#submitted" } } } };
      }
      pullRequest.threadsAdded++;
    return { data: { addPullRequestReviewThread: { thread: { id: "thread-1" } } } };
    };
    return { pullRequest, gh };
  }

  async function reviewOfPullRequest() {
    const { pullRequest, gh } = movingPullRequest();
    const setup = await setUp(undefined, gh);
    const { directory } = gitRepository();
    await setup.callTool("review", reviewRequest(directory, { pullRequest: "https://github.com/team/shop/pull/7" }));
    const item = setup.items()[0]!;
    const review = () => reviewOf(setup.store.findCanvasItem(item.id))!;
    const act = (action: Record<string, unknown>) => setup.plugins.act(item.id, action);
    const post = async (choice: Record<string, unknown> = {}) => {
      await act({ kind: "post", ...choice });
      while (review().posting) await Bun.sleep(1);
    };
    return { ...setup, pullRequest, item, headCommit: review().headCommit, review, act, post, movedOn: () => review().pullRequestMovedOn };
  }

  describe("a pull request that moved on since the review", () => {
    test("a pending review the user started on another commit is named on the review, until a post goes through once it is gone", async () => {
      const { pullRequest, headCommit, review, post } = await reviewOfPullRequest();
      pullRequest.head = headCommit;
      pullRequest.pendingReviewCommit = "d".repeat(40);
      await post();
      expect(review().pendingReviewOfOtherCommit).toEqual({ url: "https://github.com/review/1", commit: "d".repeat(40) });
      expect(review().findings[0]?.postedAs).toBeUndefined();
      expect(review().posting).toBe(false);

      pullRequest.pendingReviewCommit = null;
      await post();
      expect(review().pendingReviewOfOtherCommit).toBeUndefined();
      expect(review().pendingReviewUrl).toBe("https://github.com/review/2");
      expect(review().findings[0]?.postedAs).toEqual({ threadId: "thread-1" });
    });

    test("posting says so on the review, with the new head, rather than failing", async () => {
      const { pullRequest, post, movedOn, review, prompts } = await reviewOfPullRequest();
      pullRequest.head = "f".repeat(40);
      await post();
      expect(movedOn()).toEqual({ headCommit: "f".repeat(40), askedToReviewAgain: false });
      expect(review().posting).toBe(false);
      expect(prompts).toEqual([]);
    });

    test("Review again asks the agent once, after its turn, naming the pull request and both heads; a later push lets it ask again", async () => {
      const { pullRequest, headCommit, act, post, movedOn, prompts } = await reviewOfPullRequest();
      pullRequest.head = "a".repeat(40);
      await post();
      await Promise.all([act({ kind: "review-again" }), act({ kind: "review-again" })]);
      expect(prompts).toEqual([
        {
          conversationId: "c1",
          text: `The pull request https://github.com/team/shop/pull/7 changed since your review: its head is ${"a".repeat(40)}, your review is of ${headCommit}. Fetch the new head and review it again with ${"a".repeat(40)} as the review's head: keep the findings that still apply, drop the ones it fixed, and add new ones.`,
          afterTurn: true,
        },
      ]);
      expect(movedOn()?.askedToReviewAgain).toBe(true);

      await post();
      expect(movedOn()?.askedToReviewAgain).toBe(true);
      pullRequest.head = "b".repeat(40);
      await post();
      expect(movedOn()).toEqual({ headCommit: "b".repeat(40), askedToReviewAgain: false });
    });

    test("Review again that couldn't reach the agent can be asked again", async () => {
      const { pullRequest, act, post, movedOn, plugins } = await reviewOfPullRequest();
      pullRequest.head = "a".repeat(40);
      await post();
      plugins.sendsPromptsWith(async () => {
        throw new Error("The conversation is gone.");
      });
      await expect(act({ kind: "review-again" })).rejects.toThrow("The conversation is gone.");
      expect(movedOn()?.askedToReviewAgain).toBe(false);
    });

    test("a post that goes through, once the head is the reviewed one again, takes the note away", async () => {
      const { pullRequest, headCommit, post, movedOn, review } = await reviewOfPullRequest();
      pullRequest.head = "c".repeat(40);
      await post();
      pullRequest.head = headCommit;
      await post();
      expect(movedOn()).toBeUndefined();
      expect(review().findings[0]?.postedAs).toEqual({ threadId: "thread-1" });
    });

    describe("asked by the review's view, with nothing posted", () => {
      const checkHead = (act: (action: Record<string, unknown>) => Promise<unknown>, fresh = true) => act({ kind: "check-pull-request-head", fresh });

      test("a pull request that moved on is noted in place of Post, as a failed post would", async () => {
        const { pullRequest, act, movedOn, review, prompts } = await reviewOfPullRequest();
        pullRequest.head = "e".repeat(40);
        await checkHead(act);
        expect(movedOn()).toEqual({ headCommit: "e".repeat(40), askedToReviewAgain: false });
        expect(review().posting).toBeFalsy();
        expect(pullRequest.threadsAdded).toBe(0);
        expect(prompts).toEqual([]);
      });

      test("the note goes once the head is the reviewed one again, and a closed pull request gets none", async () => {
        const { pullRequest, headCommit, act, movedOn } = await reviewOfPullRequest();
        pullRequest.head = "e".repeat(40);
        await checkHead(act);
        pullRequest.head = headCommit;
        await checkHead(act);
        expect(movedOn()).toBeUndefined();

        pullRequest.head = "f".repeat(40);
        pullRequest.state = "closed";
        await checkHead(act);
        expect(movedOn()).toBeUndefined();
      });

      test("only the newest review of the pull request in the conversation asks, so an older one never offers Review again", async () => {
        const { pullRequest, callTool, items, plugins, store, item, movedOn } = await reviewOfPullRequest();
        const { directory } = gitRepository();
        await callTool("review", reviewRequest(directory, { pullRequest: "https://github.com/team/shop/pull/7" }));
        const newest = items().at(-1)!;
        expect(newest.id).not.toBe(item.id);
        pullRequest.head = "e".repeat(40);

        await plugins.act(item.id, { kind: "check-pull-request-head", fresh: true });
        expect(pullRequest.headAsks).toBe(0);
        expect(movedOn()).toBeUndefined();

        await plugins.act(newest.id, { kind: "check-pull-request-head", fresh: true });
        expect(reviewOf(store.findCanvasItem(newest.id))?.pullRequestMovedOn).toEqual({ headCommit: "e".repeat(40), askedToReviewAgain: false });
      });

      test("asks of one pull request share GitHub's answer while it comes, and a little while after unless the review was just opened", async () => {
        const { pullRequest, headCommit, act } = await reviewOfPullRequest();
        pullRequest.head = headCommit;
        const github = Promise.withResolvers<void>();
        pullRequest.answered = github.promise;
        const together = [checkHead(act), checkHead(act), checkHead(act, false)];
        github.resolve();
        await Promise.all(together);
        expect(pullRequest.headAsks).toBe(1);

        await checkHead(act, false);
        expect(pullRequest.headAsks).toBe(1);
        await checkHead(act);
        expect(pullRequest.headAsks).toBe(2);
      });

      test("an open pull request's answer is kept half a minute, a closed one's until its review is opened again", async () => {
        const { pullRequest, headCommit, act } = await reviewOfPullRequest();
        pullRequest.head = headCommit;
        const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));
        try {
          await checkHead(act);
          later(1);
          await checkHead(act, false);
          expect(pullRequest.headAsks).toBe(2);

          pullRequest.state = "closed";
          await checkHead(act);
          later(60);
          await checkHead(act, false);
          expect(pullRequest.headAsks).toBe(3);
          await checkHead(act);
          expect(pullRequest.headAsks).toBe(4);
        } finally {
          setSystemTime();
        }
      });

      test("an ask gh can't make changes nothing", async () => {
        const { pullRequest, act, movedOn, review } = await reviewOfPullRequest();
        pullRequest.unreachable = true;
        await checkHead(act);
        expect(movedOn()).toBeUndefined();
        expect(review().postFailure).toBeUndefined();
      });
    });

    test("Review again does nothing while the pull request is where the review left it", async () => {
      const { act, prompts } = await reviewOfPullRequest();
      await act({ kind: "review-again" });
      expect(prompts).toEqual([]);
    });
  });

  describe("posting", () => {
    test("Post answers as soon as posting starts, however long GitHub takes, and a second Post meanwhile posts nothing more", async () => {
      const { pullRequest, headCommit, review, act, post } = await reviewOfPullRequest();
      pullRequest.head = headCommit;
      const github = Promise.withResolvers<void>();
      pullRequest.answered = github.promise;
      await act({ kind: "post" });
      expect(review().posting).toBe(true);
      await act({ kind: "post" });

      github.resolve();
      await post();
      expect(review().findings[0]?.postedAs).toEqual({ threadId: "thread-1" });
      expect(review().pendingReviewUrl).toBe("https://github.com/review/2");
      expect(pullRequest.threadsAdded).toBe(1);
    });

    test("a post as Request changes submits the review with the summary, and keeps the choice and the summary on the review", async () => {
      const { pullRequest, headCommit, review, post } = await reviewOfPullRequest();
      pullRequest.head = headCommit;
      await post({ as: "request-changes", body: "Load fails on empty input." });
      expect(pullRequest.submitted).toEqual([{ event: "REQUEST_CHANGES", body: "Load fails on empty input." }]);
      expect(review()).toMatchObject({ postAs: "request-changes", postBody: "Load fails on empty input.", submittedAs: "request-changes", pendingReviewUrl: "https://github.com/review/2#submitted" });
      expect(review().findings[0]?.postedAs).toEqual({ threadId: "thread-1" });
    });

    test("a bare post, as the phone app sends, leaves the review a draft whatever the user chose here", async () => {
      const { pullRequest, headCommit, review, act, post } = await reviewOfPullRequest();
      pullRequest.head = headCommit;
      await act({ kind: "choose-post", as: "approve" });
      await post();
      expect(pullRequest.submitted).toEqual([]);
      expect(review().submittedAs).toBeUndefined();
      expect(review().postAs).toBe("approve");
    });

    test("an approval GitHub refuses keeps the comments that went and says why the review is still pending", async () => {
      const { pullRequest, headCommit, review, post } = await reviewOfPullRequest();
      pullRequest.head = headCommit;
      pullRequest.refuseSubmit = "Can not approve your own pull request";
      await post({ as: "approve", body: "" });
      expect(review().submitFailure).toBe("The review is still pending, not submitted: Can not approve your own pull request");
      expect(review().submittedAs).toBeUndefined();
      expect(review().findings[0]?.postedAs).toEqual({ threadId: "thread-1" });

      pullRequest.refuseSubmit = null;
      await post({ as: "comment", body: "Two notes." });
      expect(review().submitFailure).toBeUndefined();
      expect(review().submittedAs).toBe("comment");
      expect(pullRequest.threadsAdded).toBe(1);
    });

    test("publishing the review again keeps how the user chose to post it, and their summary", async () => {
      const { review, act, callTool, items } = await reviewOfPullRequest();
      await act({ kind: "choose-post", as: "comment", body: "Mine." });
      await callTool("review", reviewRequest(review().repository, { pullRequest: "https://github.com/team/shop/pull/7" }));
      expect(items()).toHaveLength(2);
      expect(reviewOf(items().at(-1)!)).toMatchObject({ postAs: "comment", postBody: "Mine." });
    });

    test("a review published again after the user submitted the earlier one is posted as its own verdict suggests, with its reason as the summary", async () => {
      const { pullRequest, headCommit, review, post, callTool, items } = await reviewOfPullRequest();
      pullRequest.head = headCommit;
      await post({ as: "request-changes", body: "Load fails on empty input." });
      await callTool("review", reviewRequest(review().repository, { pullRequest: "https://github.com/team/shop/pull/7", verdict: "Approve: load handles empty input now." }));
      const nextRound = reviewOf(items().at(-1)!)!;
      expect(postAsOf(nextRound)).toBe("approve");
      expect(postBodyOf(nextRound)).toBe("load handles empty input now.");
    });

    test("a summary the user sets back to the verdict's reason follows the verdict again; a way to post Mirador doesn't know is refused", async () => {
      const { review, act } = await reviewOfPullRequest();
      await act({ kind: "choose-post", body: "Mine." });
      expect(review().postBody).toBe("Mine.");
      await act({ kind: "choose-post", body: "" });
      expect(review().postBody).toBeUndefined();
      await expect(act({ kind: "choose-post", as: "merge" })).rejects.toThrow('"merge" is not a way to post a review.');
    });

    test("a post that fails as a whole says why on the review, clears progress, until the user posts again", async () => {
      const { pullRequest, headCommit, review, post } = await reviewOfPullRequest();
      pullRequest.head = headCommit;
      pullRequest.unreachable = true;
      await post();
      expect(review().postFailure).toBe("error connecting to api.github.com");
      expect(review().postProgress).toBeUndefined();
      expect(review().findings[0]?.postedAs).toBeUndefined();

      pullRequest.unreachable = false;
      await post();
      expect(review().postFailure).toBeUndefined();
      expect(review().postProgress).toBeUndefined();
      expect(review().findings[0]?.postedAs).toEqual({ threadId: "thread-1" });
    });

    test("posting updates postProgress and marks each finding posted as soon as its comment lands", async () => {
      const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
      const entered = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
      const gateFor = (name: string) => {
        if (!gates.has(name)) gates.set(name, Promise.withResolvers<void>());
        if (!entered.has(name)) entered.set(name, Promise.withResolvers<void>());
        return { gate: gates.get(name)!, entered: entered.get(name)! };
      };
      let threadCount = 0;
      let head = "";
      const gh: GitHubCli = async (args, body: any) => {
        if (args[3] === "repos/team/shop/pulls/7") {
          const step = gateFor("pulls");
          step.entered.resolve();
          await step.gate.promise;
          return { node_id: "PR_7", head: { sha: head } };
        }
        if (body.query.includes("states: PENDING")) return { data: { repository: { pullRequest: { reviews: { nodes: [] } } } } };
        if (body.query.includes("addPullRequestReview(")) {
          const step = gateFor("start");
          step.entered.resolve();
          await step.gate.promise;
          return { data: { addPullRequestReview: { pullRequestReview: { id: "PRR_2", url: "https://github.com/review/2" } } } };
        }
        if (body.query.includes("addPullRequestReviewThread(")) {
          threadCount += 1;
          const step = gateFor(`thread-${threadCount}`);
          step.entered.resolve();
          await step.gate.promise;
          return { data: { addPullRequestReviewThread: { thread: { id: `thread-${threadCount}` } } } };
        }
        const step = gateFor("submit");
        step.entered.resolve();
        await step.gate.promise;
        return { data: { submitPullRequestReview: { pullRequestReview: { url: "https://github.com/review/2#submitted" } } } };
      };

      const setup = await setUp(undefined, gh);
      const { directory } = gitRepository();
      await setup.callTool(
        "review",
        reviewRequest(directory, {
          pullRequest: "https://github.com/team/shop/pull/7",
          findings: [
            { severity: "issue", checked: "confirmed", at: "service.ts:2", title: "First note", body: "One." },
            { severity: "nit", checked: "plausible", at: "service.ts:3", title: "Second note", body: "Two." },
          ],
        }),
      );
      const item = setup.items()[0]!;
      const review = () => reviewOf(setup.store.findCanvasItem(item.id))!;
      head = review().headCommit;

      await setup.plugins.act(item.id, { kind: "post", as: "approve", body: "Ready." });
      await gateFor("pulls").entered.promise;
      expect(review().posting).toBe(true);
      expect(review().postProgress).toEqual({ stage: "checking", postAs: "approve", done: 0, total: 2, failed: 0 });

      gateFor("pulls").gate.resolve();
      await gateFor("start").entered.promise;
      expect(review().postProgress).toEqual({ stage: "starting", postAs: "approve", done: 0, total: 2, failed: 0 });

      gateFor("start").gate.resolve();
      await gateFor("thread-1").entered.promise;
      expect(review().pendingReviewUrl).toBe("https://github.com/review/2");
      expect(review().postProgress).toEqual({
        stage: "comment",
        postAs: "approve",
        done: 0,
        total: 2,
        failed: 0,
        currentId: "finding-1",
        currentLabel: "First note",
      });
      expect(review().findings[0]?.postedAs).toBeUndefined();

      gateFor("thread-1").gate.resolve();
      await gateFor("thread-2").entered.promise;
      expect(review().postProgress).toEqual({
        stage: "comment",
        postAs: "approve",
        done: 1,
        total: 2,
        failed: 0,
        currentId: "finding-2",
        currentLabel: "Second note",
      });
      expect(review().findings[0]?.postedAs).toEqual({ threadId: "thread-1" });
      expect(review().findings[1]?.postedAs).toBeUndefined();

      gateFor("thread-2").gate.resolve();
      await gateFor("submit").entered.promise;
      expect(review().postProgress).toEqual({ stage: "submitting", postAs: "approve", done: 2, total: 2, failed: 0 });
      expect(review().findings[1]?.postedAs).toEqual({ threadId: "thread-2" });

      gateFor("submit").gate.resolve();
      while (review().posting) await Bun.sleep(1);
      expect(review().posting).toBe(false);
      expect(review().postProgress).toBeUndefined();
      expect(review().submittedAs).toBe("approve");
      expect(review().pendingReviewUrl).toBe("https://github.com/review/2#submitted");
    });
  });
});

