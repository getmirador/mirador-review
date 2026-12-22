import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { fenced } from "../shared/fenced.ts";
import type { ReviewItem, TourItem } from "../shared/walkthrough-items.ts";
import { cutWithEllipsis } from "../shared/text-cut.ts";
import {
  anchorLabel,
  answersOf,
  ASKED_TO_REVIEW_AGAIN,
  carriesLineComments,
  compareUrl,
  excerptRows,
  findingNumber,
  findingSeverities,
  isCommentable,
  pendingReviewOfOtherCommitNote,
  postAsNeedsBody,
  postAsOf,
  postBodyOf,
  pullRequestMovedOnNote,
  severityLabels,
  type CodeAnchor,
  type DiffRow,
  type FindingDecision,
  type GitHubCliProblem,
  type PostAs,
  type PostProgress,
  type PullRequestMovedOn,
  type PullRequestRef,
  type Review,
  type ReviewAnswer,
  type ReviewFile,
  type ReviewFinding,
  type SubmittedAs,
  type Tour,
  type Walkthrough,
} from "../shared/review.ts";
import { highlightRows, type CodeSpan } from "./highlight.ts";
import { hints } from "./hints.ts";
import { MarkdownText } from "./Markdown.tsx";
import {
  CONTEXT_STEP,
  gapsOf,
  hiddenCount,
  hunkRowsShown,
  nothingRevealed,
  revealAll,
  revealOverNext,
  revealUnderPrevious,
  type Gap,
  type GapPlace,
  type RevealChange,
  type ShownContext,
} from "./review-context.ts";
import { DEFAULT_FLOW_BAND_SHARE, DEFAULT_REVIEW_LIST_SHARE, DEFAULT_STACKED_LIST_SHARE } from "./pane-shares.ts";
import { describePostProgress } from "./post-progress.ts";
import {
  findingsFilterCounts,
  findingsForStep,
  findingsToBulkUpdate,
  highestSeverity,
  matchesFindingsFilter,
  tabCountLabel,
  verdictTone,
  type FindingsFilter,
} from "./review-triage.ts";
import { ReviewFindBar, useReviewFind } from "./ReviewFind.tsx";
import { isMac, keyLabels, shortcutKeys } from "./shortcuts.ts";
import { Splitter, type SplitAxis } from "./Splitter.tsx";
import type { CodeSymbolTarget, PlaceInWalkthrough, ResolveSymbolResult, WalkthroughTab } from "../shared/walkthrough-actions.ts";
import {
  activeCodeOf,
  canGoBack,
  canGoForward,
  EMPTY_HISTORY,
  jumpHistoryTo,
  originTabOf,
  pushCodeJump,
  shortCodeLabel,
  stepHistory,
  summarizeHoverResult,
  symbolRuns,
  type CodePlace,
  type HoverTipSummary,
  type NavHistory,
  type TabOrigin,
} from "./code-navigation.ts";
import { useWalkthroughHost, WalkthroughHostContext, type WalkthroughHost, type WalkthroughPaneShares } from "./walkthrough-host.ts";

type WalkthroughItem = ReviewItem | TourItem;

const isReviewItem = (item: WalkthroughItem) => item.kind === "review";

type Tab = WalkthroughTab;

const tabs: { id: Tab; label: string; key: string }[] = [
  { id: "overview", label: "Overview", key: "1" },
  { id: "flow", label: "Flow", key: "2" },
  { id: "files", label: "Files", key: "3" },
  { id: "findings", label: "Findings", key: "4" },
  { id: "conversations", label: "Conversations", key: "5" },
];

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** "2 findings and 1 answer", leaving out what there is none of. */
const findingsAndAnswers = (findings: number, answers: number) =>
  [findings > 0 && countOf(findings, "finding"), answers > 0 && countOf(answers, "answer")].filter(Boolean).join(" and ");

const conversationPlace = ({ path, line }: ReviewAnswer) => (line === null ? path : `${path}:${line}`);

const MAX_TOPIC_LENGTH = 90;

/** The conversation's first comment, cut to a line, to name it in lists. */
function conversationTopic({ comments }: ReviewAnswer) {
  const firstLine = comments[0]?.body.split("\n").find((line) => line.trim())?.trim() ?? "";
  return cutWithEllipsis(firstLine, MAX_TOPIC_LENGTH - 1, MAX_TOPIC_LENGTH);
}

/** Lines picked in one block of code: rows `from` to `to` (in either order) of the block's rows. */
interface LineSelection {
  blockId: string;
  path: string;
  from: number;
  to: number;
  rows: DiffRow[];
}

const changeLetters: Record<ReviewFile["change"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R" };

const fileOf = (walk: Walkthrough, path: string) => walk.files.find((file) => file.path === path);

const isWithin = (newLine: number | null, { line, endLine }: CodeAnchor) => newLine !== null && newLine >= line && newLine <= endLine;

const marker = (row: DiffRow) => (row.kind === "added" ? "+" : row.kind === "removed" ? "-" : " ");

const diffLine = (row: DiffRow) => (row.kind === "elided" ? row.text.replaceAll("…", "@@") : `${marker(row)}${row.text}`);

/** The files the tour walks through first, in its order, then the rest as git lists them. */
function filesInReadingOrder(walk: Walkthrough) {
  const tourPaths = [...new Set(walk.flow.map((step) => step.at.path))];
  const inTour = tourPaths.flatMap((path) => walk.files.filter((file) => file.path === path));
  return [...inTour, ...walk.files.filter((file) => !tourPaths.includes(file.path))];
}

function selectionLabel({ path, rows }: Pick<LineSelection, "path" | "rows">) {
  const newLines = rows.flatMap((row) => (row.newLine === null ? [] : [row.newLine]));
  if (newLines.length > 0) return anchorLabel({ path, line: Math.min(...newLines), endLine: Math.max(...newLines) });
  const oldLines = rows.flatMap((row) => (row.oldLine === null ? [] : [row.oldLine]));
  return `${path} (removed lines ${Math.min(...oldLines)}-${Math.max(...oldLines)})`;
}

const lineToOpen = (rows: DiffRow[]) => rows.find((row) => row.newLine !== null)?.newLine ?? rows[0]?.oldLine ?? 1;

const UPDATE_THE_REVIEW =
  "If your answer changes anything in the review (a finding, the tour, the summary or the verdict), change just those parts with the update_review tool; publish the whole review again only if the code under review changed.";

/** What a question is about: lines, and the finding they belong to when it was asked from one. */
type AskingAbout = Pick<LineSelection, "path" | "rows"> & { findingId?: string };

const quoted = (text: string) => text.split("\n").map((line) => `> ${line}`).join("\n");

/** A question from a finding names it and carries its comment as the user sees it, their own rewording included. */
function questionAbout(item: WalkthroughItem, place: AskingAbout, finding: ReviewFinding | undefined, question: string, updatesReview: boolean) {
  const code = place.rows.map(diffLine).join("\n");
  const subject = finding ? `${finding.id} ("${finding.title}") at ${selectionLabel(place)}` : selectionLabel(place);
  const comment = finding ? `\n\nIts comment now reads:\n\n${quoted(finding.body)}` : "";
  const asked = `About ${subject} in the ${item.kind} "${item.title}":${comment}\n\n${fenced(code, "diff")}\n\n${question.trim()}`;
  return updatesReview ? `${asked}\n\n${UPDATE_THE_REVIEW}` : asked;
}

const AGENT_EDIT_FLASH_MS = 2000;

/** For the review on screen: the agent's edit it opened with, and the edit each part last flashed for. */
const ShownAgentEdits = createContext({ openedWith: undefined as number | undefined, flashed: new Map<string, number>() });

/**
 * Whether to draw the eye to this part for a moment because the agent changed it since the review opened. Each change
 * flashes once, when the part is first on screen: a finding the agent adds as it appears, a verdict changed while
 * another tab was open when that tab opens.
 */
function useAgentEdited(edit: Review["agentEdit"], part: string) {
  const shown = useContext(ShownAgentEdits);
  const [flashing, setFlashing] = useState(false);
  useEffect(() => {
    if (!edit || edit.at === shown.openedWith || !edit.parts.includes(part) || shown.flashed.get(part) === edit.at) return;
    shown.flashed.set(part, edit.at);
    setFlashing(true);
    const timer = setTimeout(() => setFlashing(false), AGENT_EDIT_FLASH_MS);
    return () => {
      clearTimeout(timer);
      setFlashing(false);
    };
  }, [edit?.at]);
  return flashing;
}

interface SymbolJumpRequest {
  path: string;
  line: number;
  column: number;
  lineText: string;
  anchorRect: DOMRect;
}

interface SymbolHoverTarget {
  element: HTMLElement;
  path: string;
  line: number;
  column: number;
  lineText: string;
}

const isJumpModifier = (event: { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }) =>
  event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey;

const CodeHoverContext = createContext<((target: SymbolHoverTarget | null, modifierHeld: boolean) => void) | null>(null);

const HOVER_PROBE_DELAY_MS = 60;

type JumpPopoverState =
  | { kind: "choices"; symbol: string; targets: CodeSymbolTarget[]; sourcePath: string; sourceLine: number; x: number; y: number }
  | { kind: "empty"; symbol: string; external?: string; alreadyAtDeclaration?: boolean; sourcePath: string; sourceLine: number; x: number; y: number };

export function CodeText({ text, spans, navigable = false }: { text: string; spans: CodeSpan[] | undefined; navigable?: boolean }) {
  if (!navigable) {
    if (!spans) return <code className="code-text">{text || " "}</code>;
    return (
      <code className="code-text">
        {spans.length === 0 ? " " : spans.map(({ text: piece, type }, index) => (type ? <span key={index} className={`token ${type}`}>{piece}</span> : piece))}
      </code>
    );
  }
  const runs = symbolRuns(text, spans);
  return (
    <code className="code-text">
      {runs.length === 0
        ? " "
        : runs.map((run, index) =>
            run.navigable ? (
              <span key={index} className={run.type ? `token ${run.type} code-sym` : "code-sym"} data-col={run.column}>
                {run.text}
              </span>
            ) : run.type ? (
              <span key={index} className={`token ${run.type}`}>
                {run.text}
              </span>
            ) : (
              run.text
            ),
          )}
    </code>
  );
}

function CodeBlock({
  blockId,
  path,
  rows,
  anchored,
  selection,
  onSelect,
  onJumpSymbol,
  after,
}: {
  blockId: string;
  path: string;
  rows: DiffRow[];
  anchored?: CodeAnchor;
  selection: LineSelection | null;
  onSelect: (selection: LineSelection) => void;
  onJumpSymbol?: (request: SymbolJumpRequest) => void;
  after?: (row: DiffRow) => ReactNode;
}) {
  const highlighted = useMemo(() => highlightRows(path, rows), [path, rows]);
  const ownSelection = selection?.blockId === blockId ? selection : null;
  const [first, last] = ownSelection ? [Math.min(ownSelection.from, ownSelection.to), Math.max(ownSelection.from, ownSelection.to)] : [-1, -1];
  const pick = (index: number, extend: boolean) => {
    const from = extend && ownSelection ? ownSelection.from : index;
    onSelect({ blockId, path, from, to: index, rows: rows.slice(Math.min(from, index), Math.max(from, index) + 1) });
  };
  const onHoverSymbol = useContext(CodeHoverContext);
  const symbolAtEvent = (target: EventTarget | null): SymbolHoverTarget | null => {
    const symbolElement = (target as HTMLElement | null)?.closest<HTMLElement>(".code-sym");
    if (!symbolElement) return null;
    const rowElement = symbolElement.closest<HTMLElement>("[data-row-index]");
    if (!rowElement) return null;
    const row = rows[Number(rowElement.dataset.rowIndex)];
    if (!row || row.kind === "elided") return null;
    return {
      element: symbolElement,
      path,
      line: row.newLine ?? row.oldLine ?? 1,
      column: Number(symbolElement.dataset.col ?? 0),
      lineText: row.text,
    };
  };
  const handleCodeMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!onJumpSymbol || !isJumpModifier(event)) return;
    if ((event.target as HTMLElement | null)?.closest(".code-sym")) event.preventDefault();
  };
  const handleCodeClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!onJumpSymbol || !isJumpModifier(event)) return;
    const hit = symbolAtEvent(event.target);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    onJumpSymbol({
      path: hit.path,
      line: hit.line,
      column: hit.column,
      lineText: hit.lineText,
      anchorRect: hit.element.getBoundingClientRect(),
    });
  };
  const handleCodeMouseMove = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!onJumpSymbol || !onHoverSymbol) return;
    onHoverSymbol(symbolAtEvent(event.target), isJumpModifier(event));
  };
  const handleCodeMouseLeave = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!onHoverSymbol) return;
    onHoverSymbol(null, isJumpModifier(event));
  };
  return (
    <div className="code-block" onMouseDown={handleCodeMouseDown} onClick={handleCodeClick} onMouseMove={handleCodeMouseMove} onMouseLeave={handleCodeMouseLeave}>
      {rows.map((row, index) => (
        <Fragment key={index}>
          {row.kind === "elided" ? (
            <div className={["code-row", "elided", anchored && isWithin(rows[index - 1]?.newLine ?? null, anchored) && "anchored"].filter(Boolean).join(" ")}>
              <span className="elision">{row.text}</span>
            </div>
          ) : (
            <div
              className={["code-row", row.kind, anchored && isWithin(row.newLine, anchored) && "anchored", index >= first && index <= last && "selected"]
                .filter(Boolean)
                .join(" ")}
              data-row-index={index}
              data-line={row.newLine ?? undefined}
            >
              <button
                type="button"
                className="line-number"
                data-hint={hints.reviewLineNumber}
                aria-label={`Line ${row.newLine ?? row.oldLine}`}
                onClick={(event) => pick(index, event.shiftKey)}
              >
                {row.newLine ?? row.oldLine}
              </button>
              <span className="diff-marker">{marker(row)}</span>
              <CodeText text={row.text} spans={highlighted?.[index]} navigable={Boolean(onJumpSymbol)} />
            </div>
          )}
          {after?.(row)}
        </Fragment>
      ))}
    </div>
  );
}

/** The number the agent names the finding by, so "finding 5" in chat points at #5 here. */
function FindingNumber({ findingId }: { findingId: string }) {
  const number = findingNumber(findingId);
  return number > 0 ? (
    <span className="finding-number" data-hint={hints.findingNumber}>
      #{number}
    </span>
  ) : null;
}

function DecisionToggle({
  decision,
  disabled = false,
  compact = false,
  hint,
  label,
  onChange,
}: {
  decision: FindingDecision;
  disabled?: boolean;
  compact?: boolean;
  hint: string;
  label: string;
  onChange: (decision: FindingDecision) => void;
}) {
  return (
    <div className={`decision-toggle ${decision}${compact ? " compact" : ""}`} role="group" aria-label={label} data-hint={hint}>
      <button
        type="button"
        className={`decision-option keep${decision === "keep" ? " active" : ""}`}
        aria-pressed={decision === "keep"}
        disabled={disabled}
        onClick={() => decision !== "keep" && onChange("keep")}
      >
        Keep
      </button>
      <button
        type="button"
        className={`decision-option drop${decision === "drop" ? " active" : ""}`}
        aria-pressed={decision === "drop"}
        disabled={disabled}
        onClick={() => decision !== "drop" && onChange("drop")}
      >
        Drop
      </button>
    </div>
  );
}

function FindingCard({
  item,
  finding,
  selected,
  showsCode,
  editing,
  onEditingChange,
  selection,
  onSelect,
  onJumpSymbol,
  onFocusFinding,
  onGoToCode,
  onAsk,
}: {
  item: ReviewItem;
  finding: ReviewFinding;
  selected: boolean;
  showsCode: boolean;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  selection: LineSelection | null;
  onSelect: (selection: LineSelection) => void;
  onJumpSymbol?: (request: SymbolJumpRequest) => void;
  onFocusFinding?: () => void;
  onGoToCode?: () => void;
  onAsk: () => void;
}) {
  const { review } = item;
  const agentEdited = useAgentEdited(review.agentEdit, finding.id);
  const host = useWalkthroughHost();
  const file = fileOf(review, finding.at.path);
  const update = (change: { decision?: FindingDecision; body?: string }) => host.updateFinding(finding.id, change);
  const posted = Boolean(finding.postedAs);
  const postingThis = review.posting && review.postProgress?.currentId === finding.id;
  const save = (body: string) => {
    update({ body });
    onEditingChange(false);
  };
  return (
    <article
      className={["finding", `severity-${finding.severity}`, finding.decision === "drop" && "dropped", selected && "selected", agentEdited && "agent-edited"]
        .filter(Boolean)
        .join(" ")}
      data-finding-id={finding.id}
      onClick={onFocusFinding}
    >
      <header>
        <span className="severity">{severityLabels[finding.severity]}</span>
        <span className={`checked ${finding.checked}`} data-hint={hints.findingChecked}>
          {finding.checked === "confirmed" ? "✓ confirmed" : "? plausible"}
        </span>
        <FindingNumber findingId={finding.id} />
        <span className="finding-title">{finding.title}</span>
        {onGoToCode ? (
          <button type="button" className="link anchor finding-anchor" onClick={onGoToCode}>
            {anchorLabel(finding.at)}
          </button>
        ) : (
          <span className="anchor finding-anchor">{anchorLabel(finding.at)}</span>
        )}
      </header>
      {editing ? <BodyEditor body={finding.body} onSave={save} onCancel={() => onEditingChange(false)} /> : <MarkdownText text={finding.body} />}
      {finding.evidence && (
        <details className="evidence">
          <summary>How it was checked</summary>
          <MarkdownText text={finding.evidence} />
        </details>
      )}
      {showsCode && (
        <CodeBlock
          blockId={`finding-${finding.id}`}
          path={finding.at.path}
          rows={excerptRows(file, finding.excerpt)}
          anchored={finding.at}
          selection={selection}
          onSelect={onSelect}
          onJumpSymbol={onJumpSymbol}
        />
      )}
      <footer>
        <DecisionToggle
          decision={finding.decision}
          disabled={posted || postingThis}
          hint={hints.findingDecision}
          label={`Keep or drop ${finding.title}`}
          onChange={(decision) => update({ decision })}
        />
        <FindingStatus review={review} finding={finding} file={file} />
        <span className="spacer" />
        <span className="card-actions">
          <button type="button" className="card-action" disabled={posted || postingThis || editing} onClick={() => onEditingChange(true)}>
            Edit
          </button>
          <button type="button" className="card-action" onClick={onAsk}>
            Ask
          </button>
          <button type="button" className="card-action" onClick={() => host.openInEditor(finding.at.path, finding.at.line)}>
            {host.openInLabel}
          </button>
        </span>
      </footer>
    </article>
  );
}

/** Follows the agent's rewording until the user types; from then on their draft stays, with the agent's new wording shown under it. */
function BodyEditor({ body, onSave, onCancel }: { body: string; onSave: (body: string) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(body);
  const [startedFrom, setStartedFrom] = useState(body);
  const typingAidAttributes = useWalkthroughHost().typingAidAttributes;
  const startFrom = (text: string) => {
    setDraft(text);
    setStartedFrom(text);
  };
  const agentReworded = body !== startedFrom;
  if (agentReworded && draft === startedFrom) startFrom(body);
  return (
    <div className="finding-edit">
      <textarea {...typingAidAttributes} value={draft} rows={Math.max(3, draft.split("\n").length)} onChange={(event) => setDraft(event.target.value)} autoFocus />
      {agentReworded && (
        <div className="agent-reworded" role="status">
          <p>The agent reworded this while you were editing:</p>
          <MarkdownText text={body} />
          <button type="button" className="link" onClick={() => startFrom(body)}>
            Use its wording
          </button>
        </div>
      )}
      <div className="finding-edit-actions">
        <button type="button" className="primary" onClick={() => onSave(draft)} disabled={!draft.trim()}>
          Save
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function AnswerCard({ item, answer, selected }: { item: ReviewItem; answer: ReviewAnswer; selected: boolean }) {
  const { review } = item;
  const [editing, setEditing] = useState(false);
  const agentEdited = useAgentEdited(review.agentEdit, answer.id);
  const host = useWalkthroughHost();
  const update = (change: { decision?: FindingDecision; body?: string; resolve?: boolean }) => host.updateAnswer(answer.id, change);
  const posted = Boolean(answer.postedAs);
  const postingThis = review.posting && review.postProgress?.currentId === answer.id;
  const save = (body: string) => {
    update({ body });
    setEditing(false);
  };
  return (
    <article
      className={["finding", "answer", answer.decision === "drop" && "dropped", selected && "selected", agentEdited && "agent-edited"].filter(Boolean).join(" ")}
      data-answer-id={answer.id}
    >
      <header>
        <span className="anchor">{conversationPlace(answer)}</span>
        {answer.outdated && <span className="conversation-state">Outdated</span>}
        {answer.resolved && <span className="conversation-state resolved">Resolved</span>}
        {answer.comments[0] && (
          <a href={answer.comments[0].url} target="_blank" rel="noreferrer">
            View on GitHub
          </a>
        )}
      </header>
      <ol className="conversation-comments" aria-label="Conversation">
        {answer.comments.map((comment) => (
          <li key={comment.url}>
            <span className="comment-author">{comment.author}</span>
            <MarkdownText text={comment.body} />
          </li>
        ))}
      </ol>
      <div className="answer-body">
        <span className="comment-author">Answer</span>
        {editing ? <BodyEditor body={answer.body} onSave={save} onCancel={() => setEditing(false)} /> : <MarkdownText text={answer.body} />}
      </div>
      <footer>
        <DecisionToggle
          decision={answer.decision}
          disabled={posted || postingThis}
          hint={hints.answerDecision}
          label={`Keep or drop answer for ${conversationPlace(answer)}`}
          onChange={(decision) => update({ decision })}
        />
        <AnswerStatus review={review} answer={answer} />
        {!answer.resolved && !posted && (
          <label className="resolve-choice" data-hint={answer.canResolve ? hints.answerResolve : hints.answerCannotResolve}>
            <input type="checkbox" checked={answer.resolve} disabled={!answer.canResolve || postingThis} onChange={(event) => update({ resolve: event.target.checked })} />
            Resolve when posted{answer.suggestsResolving && " (the agent suggests it)"}
          </label>
        )}
        <span className="spacer" />
        <button type="button" className="card-action" disabled={posted || postingThis || editing} onClick={() => setEditing(true)}>
          Edit
        </button>
      </footer>
    </article>
  );
}

function AnswerStatus({ review, answer }: { review: Review; answer: ReviewAnswer }) {
  if (review.posting && review.postProgress?.currentId === answer.id) {
    return (
      <span className="finding-status posting">
        {review.postProgress.stage === "resolving" ? "Resolving conversation…" : "Posting…"}
      </span>
    );
  }
  if (answer.postError) return <span className="finding-status failed">{answer.postError}</span>;
  if (answer.postedAs) return <span className="finding-status posted">On your pending review{answer.resolved && ", conversation resolved"}</span>;
  return null;
}

function FindingStatus({ review, finding, file }: { review: Review; finding: ReviewFinding; file: ReviewFile | undefined }) {
  if (finding.postedAs) return <span className="finding-status posted">On the pull request</span>;
  if (review.posting && review.postProgress?.currentId === finding.id) return <span className="finding-status posting">Posting…</span>;
  if (finding.postError) return <span className="finding-status failed">{finding.postError}</span>;
  if (finding.decision === "drop") return <span className="finding-status dropped-note">Stays local</span>;
  if (review.pullRequest && !isCommentable(file, finding.at)) {
    return (
      <span className="finding-status outside" data-hint={hints.findingOutsideDiff}>
        Outside the pull request's diff
      </span>
    );
  }
  return null;
}

const gitHubCliChecks = new Map<string, Promise<GitHubCliProblem | null>>();

/** Whether gh can post this review, asked of the host once per review until the user checks again. */
function gitHubCliCheck(itemId: string, host: WalkthroughHost) {
  if (!gitHubCliChecks.has(itemId)) {
    const check = host.checkGitHubCli();
    check.catch(() => gitHubCliChecks.delete(itemId));
    gitHubCliChecks.set(itemId, check);
  }
  return gitHubCliChecks.get(itemId)!;
}

function useGitHubCliProblem(itemId: string, postsToGitHub: boolean) {
  const host = useWalkthroughHost();
  const [problem, setProblem] = useState<GitHubCliProblem | null>(null);
  const [checking, setChecking] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!postsToGitHub) return;
    let current = true;
    setChecking(true);
    gitHubCliCheck(itemId, host)
      .then((found) => current && setProblem(found))
      .catch(() => {})
      .finally(() => current && setChecking(false));
    return () => {
      current = false;
    };
  }, [itemId, postsToGitHub, round]);
  const checkAgain = () => {
    gitHubCliChecks.delete(itemId);
    setRound((count) => count + 1);
  };
  return { problem, checking, checkAgain };
}

const PULL_REQUEST_HEAD_CHECK_EVERY_MS = 60_000;

/** A review already posted has no Post left to fail, so it asks on its own whether the pull request moved on. */
function useMovedOnCheck(itemId: string, postsToGitHub: boolean) {
  const host = useWalkthroughHost();
  useEffect(() => {
    if (!postsToGitHub) return;
    host.checkPullRequestHead({ fresh: true });
    const timer = setInterval(() => document.visibilityState === "visible" && host.checkPullRequestHead({ fresh: false }), PULL_REQUEST_HEAD_CHECK_EVERY_MS);
    return () => clearInterval(timer);
  }, [itemId, postsToGitHub]);
}

function GitHubCliHint({ problem, host, checking, onCheckAgain }: { problem: GitHubCliProblem; host: string; checking: boolean; onCheckAgain: () => void }) {
  const login = <code>gh auth login --hostname {host}</code>;
  return (
    <p className="hint github-cli-problem">
      {problem === "missing" ? (
        <>
          Posting needs the GitHub CLI, and no <code>gh</code> was found.{" "}
          <a href="https://cli.github.com" target="_blank" rel="noreferrer">
            Install it
          </a>
          , then run {login}.
        </>
      ) : (
        <>
          Posting needs <code>gh</code> logged in to {host}, and gh could not confirm that. Run {login}, or{" "}
          <code>gh auth status --hostname {host}</code> to see why.
        </>
      )}{" "}
      <button type="button" className="link" disabled={checking} onClick={onCheckAgain}>
        {checking ? "Checking…" : "Check again"}
      </button>
    </p>
  );
}

const postAsLabels: Record<PostAs, string> = { draft: "Leave as a draft", comment: "Comment", approve: "Approve", "request-changes": "Request changes" };
const submittedAsWords: Record<SubmittedAs, string> = { comment: "a comment", approve: "an approval", "request-changes": "a request for changes" };
const postAndSubmitWords: Record<SubmittedAs, string> = { comment: "comment", approve: "approve", "request-changes": "request changes" };
const submitOnlyLabels: Record<SubmittedAs, string> = { comment: "Comment on the pull request", approve: "Approve the pull request", "request-changes": "Request changes" };

function postButtonLabel(postAs: PostAs, findingsAndAnswersToPost: string) {
  if (postAs === "draft") return `Post ${findingsAndAnswersToPost} to the pull request`;
  return findingsAndAnswersToPost ? `Post ${findingsAndAnswersToPost} and ${postAndSubmitWords[postAs]}` : submitOnlyLabels[postAs];
}

/** How the review goes to the pull request: left pending, or submitted with a summary the agent's verdict starts. */
function PostAsChoice({
  item,
  postAs,
  body,
  summaryRequired,
  disabled = false,
  onChoice,
  onBody,
}: {
  item: ReviewItem;
  postAs: PostAs;
  body: string;
  summaryRequired: boolean;
  disabled?: boolean;
  onChoice: (postAs: PostAs) => void;
  onBody: (body: string) => void;
}) {
  const host = useWalkthroughHost();
  const submitChoices: SubmittedAs[] = ["comment", "approve", "request-changes"];
  const radioOption = (choice: PostAs) => (
    <label key={choice} className={`post-as-option choice-${choice}${postAs === choice ? " selected" : ""}`}>
      <input type="radio" name={`post-as-${item.id}`} checked={postAs === choice} onChange={() => onChoice(choice)} />
      <span>{postAsLabels[choice]}</span>
    </label>
  );
  return (
    <fieldset className="post-as" disabled={disabled}>
      <legend>Post as</legend>
      <div className="post-as-segmented">
        <div className="post-as-group draft-group">
          <span className="post-as-group-label">Private</span>
          {radioOption("draft")}
        </div>
        <div className="post-as-group submit-group">
          <span className="post-as-group-label">Submit publicly</span>
          <div className="post-as-public-choices">{submitChoices.map(radioOption)}</div>
        </div>
      </div>
      {postAs !== "draft" && (
        <label className="post-body">
          Summary
          <textarea
            {...host.typingAidAttributes}
            value={body}
            rows={Math.max(2, body.split("\n").length)}
            placeholder={summaryRequired ? "GitHub needs a summary for this" : "Optional"}
            onChange={(event) => onBody(event.target.value)}
            onBlur={() => host.choosePost({ body })}
          />
        </label>
      )}
    </fieldset>
  );
}

function PullRequestLink({ pullRequest }: { pullRequest: PullRequestRef }) {
  return (
    <a href={pullRequest.url} target="_blank" rel="noreferrer">
      {pullRequest.owner}/{pullRequest.repo} pull {pullRequest.number}
    </a>
  );
}

function PostProgressIndicator({ progress }: { progress: PostProgress | undefined }) {
  const display = describePostProgress(progress);
  return (
    <div className="post-progress" role="status" aria-live="polite">
      <div className="post-progress-header">
        <span className="post-progress-status" title={display.status}>
          <span className="post-spinner" aria-hidden="true" />
          <span className="post-progress-text">{display.status}</span>
        </span>
        {(display.counter || display.failedCount > 0) && (
          <span className="post-progress-counter">
            {display.counter}
            {display.failedCount > 0 && <span className="post-progress-failed"> · {display.failedCount} failed</span>}
          </span>
        )}
      </div>
      <div
        className={`post-progress-bar${display.percent === null ? " indeterminate" : ""}`}
        role="progressbar"
        aria-label="Posting progress"
        {...(display.percent !== null && { "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": display.percent })}
      >
        <span className="post-progress-fill" style={display.percent === null ? undefined : { width: `${display.percent}%` }} />
      </div>
    </div>
  );
}

function PostPanel({ item }: { item: ReviewItem }) {
  const { review } = item;
  const gitHubCli = useGitHubCliProblem(item.id, review.pullRequest !== null);
  useMovedOnCheck(item.id, review.pullRequest !== null);
  const host = useWalkthroughHost();
  const [typedBody, setTypedBody] = useState<string | null>(null);
  const [chosenPostAs, setChosenPostAs] = useState<PostAs | null>(null);
  if (!review.pullRequest) return null;
  const postAs = chosenPostAs ?? postAsOf(review);
  const choosePostAs = (choice: PostAs) => {
    setChosenPostAs(choice);
    host.choosePost({ as: choice });
  };
  const body = typedBody ?? postBodyOf(review);
  const kept = review.findings.filter((finding) => finding.decision === "keep" && !finding.postedAs);
  const toPost = kept.filter((finding) => isCommentable(fileOf(review, finding.at.path), finding.at));
  const posted = review.findings.filter((finding) => finding.postedAs).length;
  const outside = kept.length - toPost.length;
  const answers = answersOf(review);
  const answersToPost = answers.filter((answer) => answer.decision === "keep" && !answer.postedAs);
  const postedAnswers = answers.filter((answer) => answer.postedAs).length;
  const resolving = answersToPost.filter((answer) => answer.resolve && !answer.resolved).length;
  const somethingNew = toPost.length + answersToPost.length > 0;
  const canPost = somethingNew || (postAs !== "draft" && !review.submittedAs);
  const summaryRequired = postAsNeedsBody(postAs, carriesLineComments(review));
  const needsBody = summaryRequired && !body.trim();
  const progressDisplay = review.posting ? describePostProgress(review.postProgress) : null;
  const keptGoAs = `Kept findings go to the pull request as comments${answers.length > 0 ? ", and kept answers as replies in their conversations" : ""}`;
  return (
    <section className="post-panel" tabIndex={-1}>
      <h3>
        Pull request <PullRequestLink pullRequest={review.pullRequest} />
      </h3>
      <PostAsChoice item={item} postAs={postAs} body={body} summaryRequired={summaryRequired} disabled={review.posting} onChoice={choosePostAs} onBody={setTypedBody} />
      {postAs === "draft" ? (
        <p>
          {keptGoAs} on a pending review, which only you see until you submit it on GitHub. Dropped ones stay here.
        </p>
      ) : review.findings.length + answers.length > 0 ? (
        <p>
          {keptGoAs}, and posting submits your review as {submittedAsWords[postAs]}, which everyone sees at once. Dropped ones stay here.
        </p>
      ) : (
        <p>Posting submits your review as {submittedAsWords[postAs]}, which everyone sees at once.</p>
      )}
      {outside > 0 && (
        <p className="hint">
          {outside === 1 ? "1 kept finding is" : `${outside} kept findings are`} on lines outside the pull request's diff; GitHub takes no
          line comments there.
        </p>
      )}
      {resolving > 0 && (
        <p className="hint">
          {resolving === 1 ? "1 conversation is" : `${resolving} conversations are`} resolved as you post, which everyone sees at once, before you submit the
          review.
        </p>
      )}
      {gitHubCli.problem && (
        <GitHubCliHint problem={gitHubCli.problem} host={review.pullRequest.host} checking={gitHubCli.checking} onCheckAgain={gitHubCli.checkAgain} />
      )}
      {review.pendingReviewOfOtherCommit && !review.pullRequestMovedOn && (
        <p className="hint">
          {pendingReviewOfOtherCommitNote(review, review.pendingReviewOfOtherCommit)}{" "}
          <a href={review.pendingReviewOfOtherCommit.url} target="_blank" rel="noreferrer">
            Open your pending review
          </a>
        </p>
      )}
      {review.postFailure && (
        <p className="post-failure" role="alert">
          The last post failed: {review.postFailure}
        </p>
      )}
      {review.pullRequestMovedOn ? (
        <PullRequestMovedOnNote item={item} pullRequest={review.pullRequest} movedOn={review.pullRequestMovedOn} />
      ) : canPost || review.posting ? (
        <>
          {needsBody && !review.posting && <p className="hint">{postAsLabels[postAs]} needs a summary on GitHub.</p>}
          <button
            type="button"
            className={`primary post-submit tone-${postAs}`}
            disabled={review.posting || gitHubCli.problem !== null || needsBody}
            onClick={() => host.post({ as: postAs, body })}
          >
            {progressDisplay ? progressDisplay.buttonLabel : postButtonLabel(postAs, findingsAndAnswers(toPost.length, answersToPost.length))}
          </button>
          {review.posting && <PostProgressIndicator progress={review.postProgress} />}
        </>
      ) : (
        <p className="hint">Nothing new to post: no kept finding{answers.length > 0 && " or answer"} is waiting for it.</p>
      )}
      {review.submitFailure && (
        <p className="post-failure" role="alert">
          {review.submitFailure}
        </p>
      )}
      {!review.posting && review.pendingReviewUrl && review.submittedAs && (
        <p className="posted-note">
          {posted + postedAnswers > 0
            ? `${findingsAndAnswers(posted, postedAnswers)} ${posted + postedAnswers === 1 ? "is" : "are"} on your review, submitted as ${submittedAsWords[review.submittedAs]}.`
            : `Your review is submitted as ${submittedAsWords[review.submittedAs]}.`}{" "}
          <a href={review.pendingReviewUrl} target="_blank" rel="noreferrer">
            Open it on GitHub
          </a>
        </p>
      )}
      {!review.posting && review.pendingReviewUrl && !review.submittedAs && (
        <p className="posted-note">
          {findingsAndAnswers(posted, postedAnswers) || "0 findings"} {posted + postedAnswers === 1 ? "is" : "are"} on your pending review.{" "}
          <a href={review.pendingReviewUrl} target="_blank" rel="noreferrer">
            Open it on GitHub
          </a>{" "}
          to read it over and submit it.
        </p>
      )}
    </section>
  );
}

/** In place of Post, which GitHub would refuse: the agent can review the head the pull request moved on to. */
function PullRequestMovedOnNote({ item, pullRequest, movedOn }: { item: ReviewItem; pullRequest: PullRequestRef; movedOn: PullRequestMovedOn }) {
  const host = useWalkthroughHost();
  return (
    <>
      <p className="hint">
        {pullRequestMovedOnNote(item.review, movedOn.headCommit)}{" "}
        <a href={compareUrl(pullRequest, item.review.headCommit, movedOn.headCommit)} target="_blank" rel="noreferrer">
          See what changed
        </a>
      </p>
      {movedOn.askedToReviewAgain ? (
        <p className="posted-note">{ASKED_TO_REVIEW_AGAIN}</p>
      ) : (
        <button type="button" className="primary" onClick={() => host.reviewAgain()}>
          Review again
        </button>
      )}
    </>
  );
}

function FlowOutline({ walk, onStep }: { walk: Walkthrough; onStep: (index: number) => void }) {
  if (walk.flow.length === 0) return null;
  return (
    <>
      <h3>How the code flows</h3>
      <ol className="overview-flow">
        {walk.flow.map((step, index) => (
          <li key={index}>
            <button type="button" className="link" onClick={() => onStep(index)}>
              {step.title}
            </button>{" "}
            <span className="anchor">{anchorLabel(step.at)}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

const changeCounts = (walk: Walkthrough) => {
  const added = walk.files.reduce((sum, file) => sum + file.added, 0);
  const removed = walk.files.reduce((sum, file) => sum + file.removed, 0);
  return (
    <>
      {walk.files.length} files changed · <span className="added-count">+{added}</span> <span className="removed-count">−{removed}</span>
    </>
  );
};

function TourOverview({ tour, onStep }: { tour: Tour; onStep: (index: number) => void }) {
  return (
    <div className="review-overview tour-overview">
      <section className="overview-story">
        {tour.changes && (
          <p className="review-stats">
            {changeCounts(tour)} · since {tour.changes.since} ({tour.changes.sinceCommit.slice(0, 8)})
          </p>
        )}
        <MarkdownText text={tour.summary} />
        <FlowOutline walk={tour} onStep={onStep} />
      </section>
    </div>
  );
}

function Overview({
  item,
  onStep,
  onFinding,
  onAnswer,
}: {
  item: ReviewItem;
  onStep: (index: number) => void;
  onFinding: (id: string) => void;
  onAnswer: (id: string) => void;
}) {
  const { review } = item;
  const host = useWalkthroughHost();
  const answers = answersOf(review);
  const verdictEdited = useAgentEdited(review.agentEdit, "verdict");
  const summaryEdited = useAgentEdited(review.agentEdit, "summary");
  return (
    <div className="review-overview">
      <section className="overview-story">
        <p className={`verdict verdict-${verdictTone(review.verdict)} ${verdictEdited ? "agent-edited" : ""}`}>{review.verdict}</p>
        <p className="review-stats">
          {changeCounts(review)} · {review.base} ({review.baseCommit.slice(0, 8)}) → {review.headCommit.slice(0, 8)}
          {review.pullRequest && (
            <>
              {" · "}
              <PullRequestLink pullRequest={review.pullRequest} />
            </>
          )}
        </p>
        <div className={summaryEdited ? "agent-edited" : ""}>
          <MarkdownText text={review.summary} />
        </div>
        <FlowOutline walk={review} onStep={onStep} />
      </section>
      <section className="overview-findings">
        <h3>Findings</h3>
        {review.findings.length === 0 && <p className="hint">None.</p>}
        {findingSeverities.map((severity) => {
          const findings = review.findings.filter((finding) => finding.severity === severity);
          if (findings.length === 0) return null;
          return (
            <ul key={severity} className={`overview-finding-group severity-${severity}`}>
              {findings.map((finding) => {
                const postingThis = review.posting && review.postProgress?.currentId === finding.id;
                return (
                  <li key={finding.id} className={finding.decision === "drop" ? "dropped" : ""}>
                    <span className="overview-finding-info">
                      <span className="severity">{severityLabels[severity]}</span>
                      <FindingNumber findingId={finding.id} />
                      <button type="button" className="link" onClick={() => onFinding(finding.id)}>
                        {finding.title}
                      </button>
                      <span className="anchor">{anchorLabel(finding.at)}</span>
                      {postingThis && <span className="finding-status posting">Posting…</span>}
                    </span>
                    <DecisionToggle
                      compact
                      decision={finding.decision}
                      disabled={Boolean(finding.postedAs) || postingThis}
                      hint={hints.findingDecision}
                      label={`Keep or drop ${finding.title}`}
                      onChange={(decision) => host.updateFinding(finding.id, { decision })}
                    />
                  </li>
                );
              })}
            </ul>
          );
        })}
        {answers.length > 0 && (
          <>
            <h3>Conversations answered</h3>
            <ul className="overview-finding-group">
              {answers.map((answer) => {
                const postingThis = review.posting && review.postProgress?.currentId === answer.id;
                return (
                  <li key={answer.id} className={answer.decision === "drop" ? "dropped" : ""}>
                    <button type="button" className="link" onClick={() => onAnswer(answer.id)}>
                      {conversationTopic(answer)}
                    </button>
                    <span className="anchor">{conversationPlace(answer)}</span>
                    {postingThis && (
                      <span className="finding-status posting">
                        {review.postProgress?.stage === "resolving" ? "Resolving…" : "Posting…"}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <PostPanel key={item.id} item={item} />
      </section>
    </div>
  );
}

const MIN_LIST_WIDTH = 160;
const MIN_MAIN_WIDTH = 320;
const MIN_BAND_HEIGHT = 100;
const MIN_CODE_HEIGHT = 120;
const MIN_STACKED_LIST_HEIGHT = 72;

const paneSharesStyle = (listShare: number, bandShare: number, stackedListShare: number): Record<string, string> => ({
  "--review-list-share": String(listShare),
  "--flow-band": `${bandShare}fr`,
  "--flow-code": `${1 - bandShare}fr`,
  "--stacked-list-share": String(stackedListShare),
});

/**
 * A tab's list and its main pane, with a divider that resizes the list (beside the main pane when wide, or above it
 * when narrow) and, in a wide Flow tab, one that resizes the steps and explanation above the code. A drag only
 * restyles the split, and the shares are kept once it ends.
 */
function ReviewSplit({
  className,
  shares,
  resizesBand = false,
  children: [list, main],
}: {
  className: string;
  shares: WalkthroughPaneShares;
  resizesBand?: boolean;
  children: [ReactNode, ReactNode];
}) {
  const split = useRef<HTMLDivElement>(null);
  const areaAlong = (axis: SplitAxis) => () => {
    const rect = split.current!.getBoundingClientRect();
    return axis === "columns" ? { start: rect.left, size: rect.width } : { start: rect.top, size: rect.height };
  };
  const bandArea = () => {
    const rect = split.current!.getBoundingClientRect();
    const navHeight = split.current!.querySelector<HTMLElement>(".flow-step-nav")?.offsetHeight ?? 0;
    return { start: rect.top, size: Math.max(0, rect.height - navHeight) };
  };
  const showShares = (listShare: number, bandShare: number, stackedListShare: number) =>
    Object.entries(paneSharesStyle(listShare, bandShare, stackedListShare)).forEach(([name, value]) => split.current?.style.setProperty(name, value));
  return (
    <div ref={split} className={`review-split ${className}`} style={paneSharesStyle(shares.listShare, shares.bandShare, shares.stackedListShare) as CSSProperties}>
      {list}
      <Splitter
        className="list-splitter"
        label="Resize the list"
        share={shares.listShare}
        resetShare={DEFAULT_REVIEW_LIST_SHARE}
        minimumSize={MIN_LIST_WIDTH}
        secondMinimumSize={MIN_MAIN_WIDTH}
        area={areaAlong("columns")}
        onDrag={(listShare) => showShares(listShare, shares.bandShare, shares.stackedListShare)}
        onChange={shares.setListShare}
      />
      <Splitter
        className="stacked-list-splitter"
        axis="rows"
        label="Resize the list"
        share={shares.stackedListShare}
        resetShare={DEFAULT_STACKED_LIST_SHARE}
        minimumSize={MIN_STACKED_LIST_HEIGHT}
        secondMinimumSize={MIN_CODE_HEIGHT}
        area={areaAlong("rows")}
        onDrag={(stackedListShare) => showShares(shares.listShare, shares.bandShare, stackedListShare)}
        onChange={shares.setStackedListShare}
      />
      {main}
      {resizesBand && (
        <Splitter
          className="band-splitter"
          axis="rows"
          label="Resize the steps and the code"
          share={shares.bandShare}
          resetShare={DEFAULT_FLOW_BAND_SHARE}
          minimumSize={MIN_BAND_HEIGHT}
          secondMinimumSize={MIN_CODE_HEIGHT}
          area={bandArea}
          onDrag={(bandShare) => showShares(shares.listShare, bandShare, shares.stackedListShare)}
          onChange={shares.setBandShare}
        />
      )}
    </div>
  );
}

function FlowTour({
  itemId,
  walk,
  findings,
  shares,
  agentEdit,
  stepIndex,
  onStep,
  selection,
  onSelect,
  onJumpSymbol,
  onGoToCode,
  onFinding,
}: {
  itemId: string;
  walk: Walkthrough;
  findings: ReviewFinding[];
  shares: WalkthroughPaneShares;
  agentEdit: Review["agentEdit"];
  stepIndex: number;
  onStep: (index: number) => void;
  selection: LineSelection | null;
  onSelect: (selection: LineSelection) => void;
  onJumpSymbol?: (request: SymbolJumpRequest) => void;
  onGoToCode: (anchor: CodeAnchor) => void;
  onFinding?: (id: string) => void;
}) {
  const step = walk.flow[stepIndex];
  const tourEdited = useAgentEdited(agentEdit, "flow");
  const host = useWalkthroughHost();
  if (!step) return <p className="review-empty">The agent described no code flow.</p>;
  const stepFindings = findingsForStep(step, findings);
  const progressPercent = walk.flow.length > 0 ? ((stepIndex + 1) / walk.flow.length) * 100 : 0;
  return (
    <ReviewSplit className={`flow-tour ${tourEdited ? "agent-edited" : ""}`} shares={shares} resizesBand>
      <nav className="review-list" aria-label="Flow steps">
        <ol>
          {walk.flow.map((each, index) => {
            const matched = findingsForStep(each, findings);
            const topSeverity = highestSeverity(matched);
            return (
              <li key={index}>
                <button type="button" className={index === stepIndex ? "selected" : ""} onClick={() => onStep(index)}>
                  <span className="step-number">{index + 1}</span>
                  <span className="step-title">{each.title}</span>
                  {matched.length > 0 && topSeverity && (
                    <span className={`step-finding-badge severity-${topSeverity}`} data-hint={hints.flowStepFindings}>
                      {matched.length}
                    </span>
                  )}
                  <span className="anchor">{anchorLabel(each.at)}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>
      <section className="review-main flow-step">
        <div className="flow-step-text">
          <header className="flow-step-header">
            <span className="step-count">
              Step {stepIndex + 1} of {walk.flow.length}
            </span>
            <h3>{step.title}</h3>
            <button type="button" className="link anchor" onClick={() => onGoToCode(step.at)}>
              {anchorLabel(step.at)}
            </button>
            <button type="button" className="link" onClick={() => host.openInEditor(step.at.path, step.at.line)}>
              {host.openInLabel}
            </button>
          </header>
          <div className="flow-step-say">
            <MarkdownText text={step.say} />
            {stepFindings.length > 0 && onFinding && (
              <div className="flow-step-findings" aria-label="Findings on this step">
                {stepFindings.map((matched) => (
                  <button
                    key={matched.id}
                    type="button"
                    className={`flow-finding-pill severity-${matched.severity}${matched.decision === "drop" ? " dropped" : ""}`}
                    onClick={() => onFinding(matched.id)}
                  >
                    <span className="severity">{severityLabels[matched.severity]}</span>
                    <FindingNumber findingId={matched.id} />
                    <span className="flow-finding-title">{matched.title}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        <CodeBlock
          blockId={`flow-${stepIndex}`}
          path={step.at.path}
          rows={excerptRows(fileOf(walk, step.at.path), step.excerpt)}
          anchored={step.at}
          selection={selection}
          onSelect={onSelect}
          onJumpSymbol={onJumpSymbol}
        />
        <div className="flow-step-nav">
          <button type="button" disabled={stepIndex === 0} onClick={() => onStep(stepIndex - 1)}>
            ← Previous
          </button>
          <div className="flow-progress" aria-hidden="true">
            <span className="flow-progress-fill" style={{ width: `${progressPercent}%` }} />
          </div>
          <span className="flow-step-counter">
            {stepIndex + 1} / {walk.flow.length}
          </span>
          <button type="button" disabled={stepIndex === walk.flow.length - 1} onClick={() => onStep(stepIndex + 1)}>
            Next →
          </button>
        </div>
      </section>
    </ReviewSplit>
  );
}

function FindingsToolbar({
  findings,
  filter,
  onFilter,
  onKeepAll,
  onDropNits,
}: {
  findings: ReviewFinding[];
  filter: FindingsFilter;
  onFilter: (filter: FindingsFilter) => void;
  onKeepAll: () => void;
  onDropNits: () => void;
}) {
  const counts = findingsFilterCounts(findings);
  const keepAllCount = findingsToBulkUpdate(findings, "keep-all").length;
  const dropNitsCount = findingsToBulkUpdate(findings, "drop-nits").length;
  const chips: { id: FindingsFilter; label: string; count: number; extraClass?: string }[] = [
    { id: "all", label: "All", count: counts.all },
    { id: "kept", label: "Kept", count: counts.kept },
    ...(counts.dropped > 0 || filter === "dropped" ? [{ id: "dropped" as const, label: "Dropped", count: counts.dropped }] : []),
    ...findingSeverities
      .filter((severity) => counts.bySeverity[severity] > 0 || filter === severity)
      .map((severity) => ({
        id: severity as FindingsFilter,
        label: severityLabels[severity],
        count: counts.bySeverity[severity],
        extraClass: `severity-${severity}`,
      })),
  ];
  return (
    <div className="findings-toolbar" role="toolbar" aria-label="Filter and triage findings">
      <div className="findings-filters">
        {chips.map((chip) => (
          <button
            key={chip.id}
            type="button"
            className={`filter-chip ${chip.extraClass ?? ""}${filter === chip.id ? " active" : ""}`}
            aria-pressed={filter === chip.id}
            onClick={() => onFilter(chip.id)}
          >
            <span>{chip.label}</span>
            <span className="filter-chip-count">{chip.count}</span>
          </button>
        ))}
      </div>
      {(dropNitsCount > 0 || keepAllCount > 0) && (
        <div className="findings-bulk">
          {dropNitsCount > 0 && (
            <button type="button" className="card-action" data-hint={hints.dropNits} onClick={onDropNits}>
              Drop nits ({dropNitsCount})
            </button>
          )}
          {keepAllCount > 0 && (
            <button type="button" className="card-action" data-hint={hints.keepAllFindings} onClick={onKeepAll}>
              Keep all ({keepAllCount})
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function FileList({
  files,
  walk,
  findings,
  path,
  onPath,
  filterField,
  matchCounts,
}: {
  files: ReviewFile[];
  walk: Walkthrough;
  findings: ReviewFinding[];
  path: string | null;
  onPath: (path: string) => void;
  filterField: RefObject<HTMLInputElement | null>;
  /** How often each file holds the text the find bar finds. */
  matchCounts: Map<string, number>;
}) {
  const [filter, setFilter] = useState("");
  const typingAidAttributes = useWalkthroughHost().typingAidAttributes;
  const tourPaths = new Set(walk.flow.map((step) => step.at.path));
  const shown = files.filter((file) => file.path.toLowerCase().includes(filter.trim().toLowerCase()));
  const openFirstOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && shown[0]) onPath(shown[0].path);
    if (event.key === "Escape" && filter) {
      event.preventDefault();
      setFilter("");
    }
  };
  return (
    <nav className="review-list" aria-label="Changed files">
      <input
        {...typingAidAttributes}
        ref={filterField}
        className="file-filter"
        value={filter}
        placeholder="Filter files (f)"
        aria-label="Filter files"
        spellCheck={false}
        onChange={(event) => setFilter(event.target.value)}
        onKeyDown={openFirstOnEnter}
      />
      <ol>
        {shown.map((file) => {
          const findingCount = findings.filter((finding) => finding.at.path === file.path).length;
          const slash = file.path.lastIndexOf("/");
          return (
            <li key={file.path}>
              <button type="button" className={file.path === path ? "selected" : ""} title={file.path} onClick={() => onPath(file.path)}>
                <span className={`change change-${file.change}`}>{changeLetters[file.change]}</span>
                <span className="file-name">
                  <span className="file-directory">{file.path.slice(0, slash + 1)}</span>
                  {file.path.slice(slash + 1)}
                </span>
                {tourPaths.has(file.path) && (
                  <span className="in-tour" data-hint={hints.fileInTour}>
                    tour
                  </span>
                )}
                {(matchCounts.get(file.path) ?? 0) > 0 && (
                  <span className="match-count" data-hint={hints.reviewFileMatches}>
                    {matchCounts.get(file.path)}
                  </span>
                )}
                {findingCount > 0 && <span className="finding-count">{findingCount}</span>}
                <span className="added-count">+{file.added}</span>
                <span className="removed-count">−{file.removed}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export const reviewedFiles = new Map<string, Promise<string[]>>();

/** The reviewed version of a changed file, asked of the host once per review and file. */
export function reviewedFile(itemId: string, path: string, read: (path: string) => Promise<string[]>) {
  const key = `${itemId}:${path}`;
  if (!reviewedFiles.has(key)) {
    const request = read(path);
    request.catch(() => reviewedFiles.delete(key));
    reviewedFiles.set(key, request);
  }
  return reviewedFiles.get(key)!;
}

const linesLabel = (count: number) => (count === 1 ? "1 line" : `${count} lines`);

/** The row between two hunks (or at the file's top or end) that shows more of the file around them; it carries the hunk's header. */
function GapRow({
  place,
  hidden,
  wasRevealed,
  header,
  error,
  onReveal,
}: {
  place: GapPlace;
  hidden: number | null;
  wasRevealed: boolean;
  header: string | null;
  error: string | null;
  onReveal: (change: RevealChange) => void;
}) {
  const revealKeepingKeys = (change: RevealChange) => (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.currentTarget.closest<HTMLElement>(".review")?.focus({ preventScroll: true });
    onReveal(change);
  };
  if (hidden === 0 && (wasRevealed || !header)) return null;
  const fewLeft = hidden !== null && hidden <= CONTEXT_STEP;
  const down = place !== "top" && !fewLeft;
  const up = place !== "end" && !fewLeft;
  return (
    <div className="hunk-header">
      {hidden !== 0 && (
        <span className="gap-buttons">
          {down && (
            <button type="button" className="link" data-hint={hints.revealUnderPrevious} onClick={revealKeepingKeys(revealUnderPrevious)}>
              ↓ {CONTEXT_STEP} lines
            </button>
          )}
          {up && (
            <button type="button" className="link" data-hint={hints.revealOverNext} onClick={revealKeepingKeys(revealOverNext)}>
              ↑ {CONTEXT_STEP} lines
            </button>
          )}
          <button type="button" className="link" data-hint={hints.revealAll} onClick={revealKeepingKeys(revealAll(place))}>
            {hidden === null ? "Show the rest of the file" : fewLeft ? `Show ${linesLabel(hidden)}` : `All ${hidden} lines`}
          </button>
        </span>
      )}
      {header && <span className="hunk-header-text">{header}</span>}
      {error && <span className="gap-error">{error}</span>}
    </div>
  );
}

/** What was shown around each file's hunks, so it is still shown after a look at another tab or file. */
export const shownContexts = new Map<string, ShownContext>();

/** Symbol lookups already asked of the host for the open review or tour, so hover and click share one result. */
export const resolvedSymbols = new Map<string, Promise<ResolveSymbolResult>>();

const symbolCacheKey = (itemId: string, query: { path: string; line: number; column: number; lineText?: string }) =>
  `${itemId}:${query.path}:${query.line}:${query.column}:${query.lineText ?? ""}`;

export function resolveSymbolCached(
  itemId: string,
  query: { path: string; line: number; column: number; lineText?: string },
  resolve: (query: { path: string; line: number; column: number; lineText?: string }) => Promise<ResolveSymbolResult>,
) {
  const key = symbolCacheKey(itemId, query);
  if (!resolvedSymbols.has(key)) {
    const request = resolve({ path: query.path, line: query.line, column: query.column, lineText: query.lineText });
    request.catch(() => resolvedSymbols.delete(key));
    resolvedSymbols.set(key, request);
  }
  return resolvedSymbols.get(key)!;
}

/** Drops cached file lines, revealed hunks and symbol resolutions from previous review items. */
export function evictStaleReviewCaches(currentItemId: string) {
  for (const key of shownContexts.keys()) {
    if (!key.startsWith(`${currentItemId}:`)) shownContexts.delete(key);
  }
  for (const key of reviewedFiles.keys()) {
    if (!key.startsWith(`${currentItemId}:`)) reviewedFiles.delete(key);
  }
  for (const key of resolvedSymbols.keys()) {
    if (!key.startsWith(`${currentItemId}:`)) resolvedSymbols.delete(key);
  }
}

function useRevealedContext(itemId: string, file: ReviewFile, onRevealed: () => void) {
  const host = useWalkthroughHost();
  const key = `${itemId}:${file.path}`;
  const gaps = useMemo(() => gapsOf(file), [file]);
  const [shown, setShown] = useState<ShownContext | null>(() => shownContexts.get(key) ?? null);
  const [error, setError] = useState<string | null>(null);
  const fileLines = shown?.fileLines ?? null;
  const revealed = shown?.revealed ?? gaps.map(() => nothingRevealed);

  const reveal = async (gapIndex: number, change: RevealChange) => {
    try {
      const lines = await reviewedFile(itemId, file.path, host.readFile);
      const next = {
        fileLines: lines,
        revealed: revealed.map((current, index) => (index === gapIndex ? change(current, hiddenCount(gaps[index]!, current, lines.length) ?? 0) : current)),
      };
      shownContexts.set(key, next);
      setShown(next);
      setError(null);
      onRevealed();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const hunkRows = useMemo(() => hunkRowsShown(file, shown), [file, shown]);

  const gapRow = (gapIndex: number, header: string | null) => {
    const gap: Gap | undefined = gaps[gapIndex];
    if (!gap) return null;
    const current = revealed[gapIndex]!;
    return (
      <GapRow
        place={gapIndex === 0 ? "top" : gapIndex === gaps.length - 1 ? "end" : "between"}
        hidden={hiddenCount(gap, current, fileLines?.length ?? null)}
        wasRevealed={current.top + current.bottom > 0}
        header={header}
        error={error}
        onReveal={(change) => void reveal(gapIndex, change)}
      />
    );
  };

  return { hunkRows, gapRow, lastGap: gaps.length - 1 };
}

function FileDiff({
  itemId,
  walk,
  findings: allFindings,
  findingCard: card,
  file,
  hunkIndex,
  selection,
  onSelect,
  onJumpSymbol,
  onRevealed,
}: {
  itemId: string;
  walk: Walkthrough;
  findings: ReviewFinding[];
  findingCard: (finding: ReviewFinding) => ReactNode;
  file: ReviewFile;
  hunkIndex: number;
  selection: LineSelection | null;
  onSelect: (selection: LineSelection) => void;
  onJumpSymbol?: (request: SymbolJumpRequest) => void;
  onRevealed: () => void;
}) {
  const host = useWalkthroughHost();
  const { hunkRows, gapRow, lastGap } = useRevealedContext(itemId, file, onRevealed);
  const findings = allFindings.filter((finding) => finding.at.path === file.path);
  const shownLines = new Set(hunkRows.flat().map((row) => row.newLine));
  const onDiff = findings.filter((finding) => shownLines.has(finding.at.endLine));
  const elsewhere = findings.filter((finding) => !onDiff.includes(finding));
  const steps = walk.flow.map((step, index) => ({ step, index })).filter(({ step }) => step.at.path === file.path);
  const afterRow = (row: DiffRow) => (
    <>
      {steps
        .filter(({ step }) => row.newLine === step.at.line)
        .map(({ step, index }) => (
          <div key={`step-${index}`} className="flow-marker">
            Flow step {index + 1}: {step.title}
          </div>
        ))}
      {onDiff.filter((finding) => row.newLine === finding.at.endLine).map(card)}
    </>
  );
  return (
    <section className="review-main file-diff">
      <header className="file-header">
        <span className={`change change-${file.change}`}>{changeLetters[file.change]}</span>
        <h3>{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</h3>
        <span className="added-count">+{file.added}</span>
        <span className="removed-count">−{file.removed}</span>
        <span className="spacer" />
        {file.change !== "deleted" && (
          <button type="button" className="link" onClick={() => host.openInEditor(file.path, lineToOpen(file.hunks[hunkIndex]?.rows ?? []))}>
            {host.openInLabel}
          </button>
        )}
      </header>
      {elsewhere.length > 0 && (
        <div className="findings-elsewhere">
          <p className="hint">On lines this diff doesn't show:</p>
          {elsewhere.map(card)}
        </div>
      )}
      {file.hiddenBecause && <p className="review-empty">Not shown: {file.hiddenBecause}.</p>}
      {!file.hiddenBecause && file.hunks.length === 0 && <p className="review-empty">No changes to its lines{file.change === "renamed" ? "; only renamed" : ""}.</p>}
      {file.hunks.map((hunk, index) => (
        <div key={index} className={`hunk ${index === hunkIndex ? "current" : ""}`} data-hunk={index}>
          {gapRow(index, hunk.header || `line ${hunk.newStart}`)}
          <CodeBlock blockId={`file-${file.path}-${index}`} path={file.path} rows={hunkRows[index]!} selection={selection} onSelect={onSelect} onJumpSymbol={onJumpSymbol} after={afterRow} />
          {index === file.hunks.length - 1 && gapRow(lastGap, null)}
        </div>
      ))}
    </section>
  );
}

function AskAboutLines({
  label,
  canUpdateReview,
  onSend,
  onClose,
}: {
  label: string;
  canUpdateReview: boolean;
  onSend: (question: string, updatesReview: boolean) => void;
  onClose: () => void;
}) {
  const [question, setQuestion] = useState("");
  const typingAidAttributes = useWalkthroughHost().typingAidAttributes;
  const { primary } = keyLabels();
  const sendOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (question.trim()) onSend(question, canUpdateReview && (isMac ? event.metaKey : event.ctrlKey));
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };
  return (
    <div className="ask-about-lines" role="dialog" aria-label="Ask the agent about these lines">
      <div className="ask-about-label">Ask the agent about {label}</div>
      <textarea
        {...typingAidAttributes}
        autoFocus
        value={question}
        rows={2}
        placeholder={`Your question (Enter asks, ${canUpdateReview ? `${primary}Enter asks and updates the review, ` : ""}Shift+Enter for a new line, Esc cancels)`}
        onChange={(event) => setQuestion(event.target.value)}
        onKeyDown={sendOnEnter}
      />
      <div className="ask-about-actions">
        <button type="button" className="primary" disabled={!question.trim()} onClick={() => onSend(question, false)}>
          Ask
        </button>
        {canUpdateReview && (
          <button type="button" disabled={!question.trim()} onClick={() => onSend(question, true)} data-hint={hints.askAndUpdateReview}>
            Ask and update the review
          </button>
        )}
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * A view takes focus only while the click that opened it is fresh: after that, as on a slow machine, it doesn't get it
 * in Mirador either, and Chromium refuses it in a sandboxed frame, as the website's playground gives the view, with an
 * error in the console.
 */
const frameMayTakeFocus = () => navigator.userActivation?.isActive ?? true;

const isTextField = (target: EventTarget) => target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;

function useScrollIntoView(
  root: RefObject<HTMLElement | null>,
  selector: string | null,
  when: unknown = selector,
  {
    exceptOnOpening = false,
    justRestored,
    scrolledByFind,
  }: { exceptOnOpening?: boolean; justRestored?: RefObject<boolean>; scrolledByFind?: RefObject<boolean> } = {},
) {
  const opened = useRef(false);
  useEffect(() => {
    const opening = !opened.current;
    opened.current = true;
    if (scrolledByFind?.current) {
      scrolledByFind.current = false;
      return;
    }
    if (selector && !(opening && exceptOnOpening) && !justRestored?.current) root.current?.querySelector(selector)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [when]);
}


/** Full-file view opened by jumping to a symbol or an unmodified anchor, with navigation breadcrumbs and diff marks when changed. */
function CodeView({
  itemId,
  walk,
  showsChanges,
  place,
  history,
  selection,
  onSelect,
  onJumpSymbol,
  onBack,
  onForward,
  onBreadcrumb,
  onViewDiff,
  onClose,
  onLoadedLines,
}: {
  itemId: string;
  walk: Walkthrough;
  showsChanges: boolean;
  place: CodePlace;
  history: NavHistory;
  selection: LineSelection | null;
  onSelect: (selection: LineSelection) => void;
  onJumpSymbol: (request: SymbolJumpRequest) => void;
  onBack: () => void;
  onForward: () => void;
  onBreadcrumb: (index: number) => void;
  onViewDiff: (path: string) => void;
  onClose: () => void;
  onLoadedLines: (lines: string[] | null) => void;
}) {
  const host = useWalkthroughHost();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<{ path: string; lines: string[] } | null>(null);
  const [error, setError] = useState<{ path: string; message: string } | null>(null);
  const lines = loaded?.path === place.path ? loaded.lines : null;
  const loadError = error?.path === place.path ? error.message : null;
  const modifiedFile = fileOf(walk, place.path);

  useEffect(() => {
    let cancelled = false;
    onLoadedLines(null);
    reviewedFile(itemId, place.path, host.readFile).then(
      (result) => {
        if (cancelled) return;
        setLoaded({ path: place.path, lines: result });
        setError(null);
        onLoadedLines(result);
      },
      (failure) => {
        if (cancelled) return;
        setError({ path: place.path, message: failure instanceof Error ? failure.message : String(failure) });
        onLoadedLines(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [itemId, place.path]);

  const rows = useMemo(() => (lines ? excerptRows(modifiedFile, { startLine: 1, lines }) : null), [modifiedFile, lines]);
  const anchored = useMemo<CodeAnchor>(() => ({ path: place.path, line: place.line, endLine: place.endLine ?? place.line }), [place.path, place.line, place.endLine]);

  useLayoutEffect(() => {
    if (!rows) return;
    const scroller = bodyRef.current;
    const targetRow = scroller?.querySelector<HTMLElement>(`[data-line="${place.line}"]`);
    if (!scroller || !targetRow) return;
    const rowBox = targetRow.getBoundingClientRect();
    const scrollerBox = scroller.getBoundingClientRect();
    scroller.scrollTop += rowBox.top - scrollerBox.top - (scroller.clientHeight - rowBox.height) / 2;
  }, [rows, place.path, place.line]);

  const trail = history.entries.slice(0, history.index + 1);
  const collapsed = trail.length > 5;
  const visibleCrumbs: ({ index: number; ellipsis?: false } | { ellipsis: true })[] = collapsed
    ? [{ index: 0 }, { ellipsis: true }, { index: trail.length - 3 }, { index: trail.length - 2 }, { index: trail.length - 1 }]
    : trail.map((_, index) => ({ index }));
  const slash = place.path.lastIndexOf("/");

  return (
    <section className="code-view" aria-label={`Code: ${place.path}`}>
      <div className="code-nav-bar">
        <div className="code-nav-buttons">
          <button type="button" className="icon code-nav-step" aria-label="Back" data-hint={hints.codeNavBack} disabled={!canGoBack(history)} onClick={onBack}>
            ←
          </button>
          <button type="button" className="icon code-nav-step" aria-label="Forward" data-hint={hints.codeNavForward} disabled={!canGoForward(history)} onClick={onForward}>
            →
          </button>
        </div>
        <nav className="code-breadcrumbs" aria-label="Code navigation">
          {visibleCrumbs.map((crumb, crumbPos) => {
            if (crumb.ellipsis) {
              return (
                <Fragment key="ellipsis">
                  <span className="code-crumb-sep" aria-hidden="true">
                    ›
                  </span>
                  <span className="code-crumb-ellipsis">…</span>
                </Fragment>
              );
            }
            const entry = trail[crumb.index]!;
            const isCurrent = crumb.index === history.index;
            const label = entry.kind === "tab" ? entry.label : shortCodeLabel(entry);
            const title = entry.kind === "tab" ? entry.label : `${entry.path}:${entry.line}`;
            return (
              <Fragment key={crumb.index}>
                {crumbPos > 0 && (
                  <span className="code-crumb-sep" aria-hidden="true">
                    ›
                  </span>
                )}
                <button
                  type="button"
                  className={`code-crumb${isCurrent ? " current" : ""}`}
                  aria-current={isCurrent ? "location" : undefined}
                  title={title}
                  onClick={() => !isCurrent && onBreadcrumb(crumb.index)}
                >
                  {label}
                </button>
              </Fragment>
            );
          })}
        </nav>
        <span className="spacer" />
        <div className="code-nav-actions">
          {modifiedFile ? (
            <>
              <span className={`change change-${modifiedFile.change}`}>{changeLetters[modifiedFile.change]}</span>
              <span className="added-count">+{modifiedFile.added}</span>
              <span className="removed-count">−{modifiedFile.removed}</span>
              <button type="button" className="link" data-hint={hints.codeNavViewDiff} onClick={() => onViewDiff(place.path)}>
                View diff
              </button>
            </>
          ) : (
            showsChanges && <span className="unmodified-badge">Unmodified</span>
          )}
          <button type="button" className="link" onClick={() => host.openInEditor(place.path, place.line)}>
            {host.openInLabel}
          </button>
          <button type="button" className="icon code-nav-close" aria-label="Close code view" data-hint={hints.codeNavClose} onClick={onClose}>
            ×
          </button>
        </div>
      </div>
      <div className="code-view-path" title={`${place.path}:${place.line}`}>
        {slash >= 0 && <span className="file-directory">{place.path.slice(0, slash + 1)}</span>}
        <span className="code-view-filename">{place.path.slice(slash + 1)}</span>
        <span className="code-view-line">:{place.endLine && place.endLine > place.line ? `${place.line}-${place.endLine}` : place.line}</span>
      </div>
      <div ref={bodyRef} className="review-main code-view-body">
        {loadError ? (
          <p className="review-empty">{loadError}</p>
        ) : rows ? (
          <CodeBlock
            blockId={`code-${place.path}`}
            path={place.path}
            rows={rows}
            anchored={anchored}
            selection={selection}
            onSelect={onSelect}
            onJumpSymbol={onJumpSymbol}
          />
        ) : (
          <p className="review-empty">Loading {place.path}…</p>
        )}
      </div>
    </section>
  );
}

/** Disambiguation menu for multiple symbol definitions, or an external/not-found notice right beside the clicked token. */
function SymbolJumpPopover({
  state,
  onPick,
  onClose,
}: {
  state: JumpPopoverState;
  onPick: (target: CodeSymbolTarget) => void;
  onClose: () => void;
}) {
  const host = useWalkthroughHost();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    setActiveIndex(0);
    if (state.kind === "choices" && frameMayTakeFocus()) popoverRef.current?.focus({ preventScroll: true });
  }, [state]);

  useEffect(() => {
    if (state.kind !== "choices") return;
    popoverRef.current?.querySelector<HTMLElement>(".symbol-popover-list button.active")?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, state]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [onClose]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (state.kind !== "choices") return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      setActiveIndex((index) => (index + 1) % state.targets.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      setActiveIndex((index) => (index - 1 + state.targets.length) % state.targets.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const target = state.targets[activeIndex];
      if (target) onPick(target);
    }
  };

  return (
    <div
      ref={popoverRef}
      className={`symbol-popover${state.kind === "empty" ? " empty" : ""}`}
      role="dialog"
      aria-label={state.kind === "choices" ? `Definitions of ${state.symbol}` : `Symbol ${state.symbol}`}
      tabIndex={-1}
      style={{ left: `${state.x}px`, top: `${state.y}px` }}
      onKeyDown={onKeyDown}
    >
      {state.kind === "choices" ? (
        <>
          <div className="symbol-popover-header">
            <span>
              Definitions of <code>{state.symbol}</code>
            </span>
            <span className="symbol-popover-count">{state.targets.length}</span>
          </div>
          <ol className="symbol-popover-list" role="listbox">
            {state.targets.map((target, index) => {
              const slash = target.path.lastIndexOf("/");
              return (
                <li key={`${target.path}:${target.line}`} role="option" aria-selected={index === activeIndex}>
                  <button
                    type="button"
                    className={index === activeIndex ? "active" : ""}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => onPick(target)}
                  >
                    <span className="symbol-target-head">
                      <span className="symbol-target-path">
                        {slash >= 0 && <span className="file-directory">{target.path.slice(0, slash + 1)}</span>}
                        <span className="symbol-target-file">{target.path.slice(slash + 1)}</span>
                        <span className="symbol-target-line">:{target.line}</span>
                      </span>
                      <span className="symbol-target-kind">{target.kind}</span>
                    </span>
                    <code className="symbol-target-preview">{target.preview}</code>
                  </button>
                </li>
              );
            })}
          </ol>
        </>
      ) : (
        <div className="symbol-popover-empty">
          <div className="symbol-popover-message">
            {state.external ? (
              <>
                <strong>External symbol</strong> (<code>{state.external}</code>) — not in this repository.
              </>
            ) : state.alreadyAtDeclaration ? (
              <>
                Already at the declaration of <code>{state.symbol}</code>.
              </>
            ) : (
              <>
                No definition found for <code>{state.symbol}</code>.
              </>
            )}
          </div>
          <div className="symbol-popover-empty-actions">
            {!state.alreadyAtDeclaration && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  host.openInEditor(state.sourcePath, state.sourceLine);
                  onClose();
                }}
              >
                {host.openInLabel}
              </button>
            )}
            <button type="button" className="icon" aria-label="Dismiss" onClick={onClose}>
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A review or a tour as a guided read: the agent's summary, a tour of the code flow and the diff; a review adds the
 * findings on their lines, to keep, drop, edit and post. Keys: 1-5 tabs, ←/→ tour steps, j/k changes, n/p findings,
 * f files, o open in the editor, a ask the agent about the selected lines.
 */
export function WalkthroughView({ item, host }: { item: WalkthroughItem; host: WalkthroughHost }) {
  return (
    <WalkthroughHostContext.Provider value={host}>
      <Walkthrough item={item} />
    </WalkthroughHostContext.Provider>
  );
}

function Walkthrough({ item }: { item: WalkthroughItem }) {
  const host = useWalkthroughHost();
  const reviewItem = isReviewItem(item) ? item : null;
  const review = reviewItem?.review ?? null;
  const walk: Walkthrough = isReviewItem(item) ? item.review : item.tour;
  const showsChanges = isReviewItem(item) || item.tour.changes !== null;
  const findings = review?.findings ?? [];
  const root = useRef<HTMLDivElement>(null);
  const filterField = useRef<HTMLInputElement>(null);
  const files = useMemo(() => filesInReadingOrder(walk), [walk.files, walk.flow]);
  const [placeLeft] = useState(host.placeLeft);
  const [scrolled] = useState(() => placeLeft?.scrolled ?? {});
  const [tab, setTab] = useState<Tab>(placeLeft?.tab ?? "overview");
  const [chosenStep, setStepIndex] = useState(placeLeft?.stepIndex ?? 0);
  const paneShares = host.paneShares;
  const stepIndex = Math.min(chosenStep, Math.max(walk.flow.length - 1, 0));
  const [path, setPath] = useState<string | null>(placeLeft?.path ?? files[0]?.path ?? null);
  const [hunkIndex, setHunkIndex] = useState(placeLeft?.hunkIndex ?? 0);
  const [findingId, setFindingId] = useState<string | null>(placeLeft?.findingId ?? findings[0]?.id ?? null);
  const answers = review ? answersOf(review) : [];
  const [answerId, setAnswerId] = useState<string | null>(placeLeft?.answerId ?? null);
  const tabShown: Record<Tab, boolean> = { overview: true, flow: true, files: showsChanges, findings: review !== null, conversations: answers.length > 0 };
  const shownTabs = tabs.filter(({ id }) => tabShown[id]);
  const [selection, setSelection] = useState<LineSelection | null>(null);
  const [asking, setAsking] = useState<AskingAbout | null>(null);
  const [sentNote, setSentNote] = useState<string | null>(null);
  const [findingsFilter, setFindingsFilter] = useState<FindingsFilter>("all");
  const [editingFindingId, setEditingFindingId] = useState<string | null>(null);
  const [shownAgentEdits] = useState(() => ({ openedWith: review?.agentEdit?.at, flashed: new Map<string, number>() }));
  const [navHistory, setNavHistory] = useState<NavHistory>(EMPTY_HISTORY);
  const [jumpPopover, setJumpPopover] = useState<JumpPopoverState | null>(null);
  const [hoverTip, setHoverTip] = useState<{ summary: HoverTipSummary; x: number; y: number } | null>(null);
  const jumpRequestId = useRef(0);
  const activeCodeLines = useRef<string[] | null>(null);
  const hoveredSymRef = useRef<SymbolHoverTarget | null>(null);
  const activeHoverElRef = useRef<HTMLElement | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverProbeIdRef = useRef(0);
  const activeCode = activeCodeOf(navHistory);
  const fullscreen = host.fullscreen;
  const file = files.find((each) => each.path === path) ?? files[0];
  const finding = findings.find(({ id }) => id === findingId);
  const keptFindingsCount = findings.filter((each) => each.decision === "keep").length;
  const keptAnswersCount = answers.filter((each) => each.decision === "keep").length;
  const visibleFindings = useMemo(
    () => findings.filter((each) => matchesFindingsFilter(each, findingsFilter)),
    [findings, findingsFilter],
  );

  const clearHoverVisual = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    hoverProbeIdRef.current += 1;
    activeHoverElRef.current?.classList.remove("code-sym-pending", "code-sym-jumpable");
    activeHoverElRef.current = null;
    setHoverTip(null);
  };

  const probeHoveredSymbol = (target: SymbolHoverTarget) => {
    if (!host.resolveSymbol || jumpPopover) return;
    if (activeHoverElRef.current === target.element) return;
    clearHoverVisual();
    activeHoverElRef.current = target.element;
    const probeId = ++hoverProbeIdRef.current;
    const resolve = host.resolveSymbol;
    const key = symbolCacheKey(item.id, target);
    const runProbe = () => {
      resolveSymbolCached(item.id, target, resolve).then(
        (result) => {
          if (hoverProbeIdRef.current !== probeId || !target.element.isConnected) return;
          target.element.classList.remove("code-sym-pending");
          const summary = summarizeHoverResult(result);
          if (summary?.jumpable) target.element.classList.add("code-sym-jumpable");
          if (!summary) return;
          const rect = target.element.getBoundingClientRect();
          const container = root.current?.getBoundingClientRect();
          if (!container) return;
          const tipWidth = Math.min(420, Math.max(220, container.width - 16));
          const x = Math.max(8, Math.min(rect.left - container.left, container.width - tipWidth - 8));
          const tipHeight = summary.preview ? 54 : 30;
          const above = rect.top - container.top - tipHeight - 6;
          const below = rect.bottom - container.top + 6;
          const y = above >= 8 ? above : Math.max(8, Math.min(below, container.height - tipHeight - 8));
          setHoverTip({ summary, x, y });
        },
        () => {
          if (hoverProbeIdRef.current !== probeId) return;
          target.element.classList.remove("code-sym-pending");
        },
      );
    };
    if (resolvedSymbols.has(key)) {
      runProbe();
    } else {
      target.element.classList.add("code-sym-pending");
      hoverTimerRef.current = setTimeout(runProbe, HOVER_PROBE_DELAY_MS);
    }
  };

  const hoverActionsRef = useRef({ probe: probeHoveredSymbol, clear: clearHoverVisual });
  hoverActionsRef.current = { probe: probeHoveredSymbol, clear: clearHoverVisual };

  const handleHoverSymbol = (target: SymbolHoverTarget | null, modifierHeld: boolean) => {
    hoveredSymRef.current = target;
    if (modifierHeld && target) hoverActionsRef.current.probe(target);
    else hoverActionsRef.current.clear();
  };

  useEffect(() => {
    evictStaleReviewCaches(item.id);
    setFindingsFilter("all");
    setEditingFindingId(null);
    setNavHistory(EMPTY_HISTORY);
    setJumpPopover(null);
    hoverActionsRef.current.clear();
  }, [item.id]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isJumpModifier(event) && hoveredSymRef.current?.element.isConnected) {
        hoverActionsRef.current.probe(hoveredSymRef.current);
      }
    };
    const onKeyUp = (event: globalThis.KeyboardEvent) => {
      if (!isJumpModifier(event)) hoverActionsRef.current.clear();
    };
    const onBlur = () => hoverActionsRef.current.clear();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      hoverActionsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const view = root.current;
    const clearOnScroll = () => hoverActionsRef.current.clear();
    view?.addEventListener("scroll", clearOnScroll, { capture: true, passive: true });
    return () => view?.removeEventListener("scroll", clearOnScroll, { capture: true });
  }, []);

  useEffect(() => {
    const typingElsewhere = isTextField(document.activeElement ?? document.body) && !document.activeElement?.closest("[inert]");
    if (!typingElsewhere && frameMayTakeFocus()) root.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    host.leavePlace({ tab, stepIndex: chosenStep, path, hunkIndex, findingId, answerId, scrolled });
  }, [tab, chosenStep, path, hunkIndex, findingId, answerId]);
  useEffect(() => {
    if (activeCode) return;
    const view = root.current;
    const rememberScroll = ({ target }: Event) => {
      if (target instanceof HTMLElement && target !== view) (scrolled[tab] ??= {})[target.className] = target.scrollTop;
    };
    view?.addEventListener("scroll", rememberScroll, { capture: true, passive: true });
    return () => view?.removeEventListener("scroll", rememberScroll, { capture: true });
  }, [tab, activeCode !== null]);
  // A tab the user switches back to shows where they left it; a jump to a place in a tab shows that place.
  const reopening = useRef(true);
  const justRestored = useRef(false);
  useLayoutEffect(() => {
    if (activeCode) return;
    const saved = reopening.current ? scrolled[tab] : undefined;
    reopening.current = false;
    justRestored.current = saved !== undefined && Object.keys(saved).length > 0;
    Object.entries(saved ?? {}).forEach(([className, top]) => {
      const part = root.current?.querySelector(`[class="${className}"]`);
      if (part) part.scrollTop = top;
    });
  }, [tab, activeCode !== null]);
  const keepsPlaceLeft = { exceptOnOpening: placeLeft !== undefined, justRestored };
  const scrolledByFind = useRef(false);
  useScrollIntoView(root, !activeCode && tab === "files" ? `[data-hunk="${hunkIndex}"]` : null, `${activeCode !== null} ${tab} ${file?.path} ${hunkIndex}`, {
    ...keepsPlaceLeft,
    scrolledByFind,
  });
  useScrollIntoView(root, !activeCode && findingId && (tab === "files" || tab === "findings") ? `[data-finding-id="${findingId}"]` : null, undefined, keepsPlaceLeft);
  useScrollIntoView(root, !activeCode && answerId && tab === "conversations" ? `[data-answer-id="${answerId}"]` : null, undefined, keepsPlaceLeft);
  useEffect(() => {
    justRestored.current = false;
  }, [tab, activeCode !== null]);

  const currentTabOrigin = (): TabOrigin => {
    if (tab === "flow" && walk.flow[stepIndex]) {
      return { kind: "tab", tab, stepIndex, path, hunkIndex, findingId, label: `Step ${stepIndex + 1}: ${walk.flow[stepIndex]!.title}` };
    }
    if (tab === "files" && file) {
      return { kind: "tab", tab, stepIndex, path: file.path, hunkIndex, findingId, label: file.path.split("/").at(-1) ?? file.path };
    }
    if (tab === "findings" && finding) {
      const num = findingNumber(finding.id);
      return { kind: "tab", tab, stepIndex, path, hunkIndex, findingId: finding.id, label: num > 0 ? `Finding #${num}` : finding.title };
    }
    return { kind: "tab", tab, stepIndex, path, hunkIndex, findingId, label: tabs.find((each) => each.id === tab)?.label ?? "Back" };
  };

  const restoreOrigin = (origin: TabOrigin) => {
    reopening.current = true;
    setTab(origin.tab);
    setStepIndex(origin.stepIndex);
    setPath(origin.path);
    setHunkIndex(origin.hunkIndex);
    setFindingId(origin.findingId);
  };

  const applyHistory = (next: NavHistory) => {
    clearHoverVisual();
    setNavHistory(next);
    setSelection(null);
    setJumpPopover(null);
    const entry = next.index >= 0 ? next.entries[next.index] : undefined;
    if (entry?.kind === "tab") restoreOrigin(entry);
    root.current?.focus({ preventScroll: true });
  };

  const openCodePlace = (target: CodePlace) => {
    clearHoverVisual();
    setSelection(null);
    setJumpPopover(null);
    setSentNote(null);
    setNavHistory((current) => pushCodeJump(current, currentTabOrigin(), target));
    root.current?.focus({ preventScroll: true });
  };

  const closeCodeView = () => {
    const origin = originTabOf(navHistory);
    clearHoverVisual();
    setNavHistory(EMPTY_HISTORY);
    setSelection(null);
    setJumpPopover(null);
    if (origin) restoreOrigin(origin);
    root.current?.focus({ preventScroll: true });
  };

  const popoverPosition = (anchorRect: DOMRect, estimatedHeight: number) => {
    const container = root.current?.getBoundingClientRect();
    if (!container) return { x: 16, y: 48 };
    const popoverWidth = Math.min(440, Math.max(240, container.width - 16));
    const x = Math.max(8, Math.min(anchorRect.left - container.left, container.width - popoverWidth - 8));
    const below = anchorRect.bottom - container.top + 6;
    const fitsBelow = below + estimatedHeight <= container.height - 8;
    const above = anchorRect.top - container.top - estimatedHeight - 6;
    const y = fitsBelow || above < 8 ? Math.max(8, Math.min(below, container.height - 80)) : above;
    return { x, y };
  };

  const jumpToSymbol = async (request: SymbolJumpRequest) => {
    if (!host.resolveSymbol) return;
    const id = ++jumpRequestId.current;
    clearHoverVisual();
    setJumpPopover(null);
    try {
      const result = await resolveSymbolCached(item.id, request, host.resolveSymbol);
      if (jumpRequestId.current !== id || !result.symbol) return;
      if (result.targets.length === 1) {
        const only = result.targets[0]!;
        openCodePlace({ kind: "code", path: only.path, line: only.line, endLine: only.endLine, symbol: result.symbol });
        return;
      }
      if (result.targets.length > 1) {
        const estimatedHeight = Math.min(320, 44 + result.targets.length * 52);
        const { x, y } = popoverPosition(request.anchorRect, estimatedHeight);
        setJumpPopover({ kind: "choices", symbol: result.symbol, targets: result.targets, sourcePath: request.path, sourceLine: request.line, x, y });
        return;
      }
      const { x, y } = popoverPosition(request.anchorRect, 80);
      setJumpPopover({
        kind: "empty",
        symbol: result.symbol,
        external: result.external,
        alreadyAtDeclaration: result.alreadyAtDeclaration,
        sourcePath: request.path,
        sourceLine: request.line,
        x,
        y,
      });
    } catch (failure) {
      if (jumpRequestId.current !== id) return;
      const { x, y } = popoverPosition(request.anchorRect, 80);
      setJumpPopover({
        kind: "empty",
        symbol: failure instanceof Error ? failure.message : String(failure),
        sourcePath: request.path,
        sourceLine: request.line,
        x,
        y,
      });
    }
  };

  const navHistoryRef = useRef(navHistory);
  navHistoryRef.current = navHistory;

  const historyActionsRef = useRef({
    step: (delta: -1 | 1) => applyHistory(stepHistory(navHistoryRef.current, delta)),
  });
  historyActionsRef.current = {
    step: (delta: -1 | 1) => applyHistory(stepHistory(navHistoryRef.current, delta)),
  };

  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      if ((event.button === 3 && canGoBack(navHistoryRef.current)) || (event.button === 4 && canGoForward(navHistoryRef.current))) {
        event.preventDefault();
      }
    };
    const onMouseUp = (event: MouseEvent) => {
      if (event.button === 3 && canGoBack(navHistoryRef.current)) {
        event.preventDefault();
        historyActionsRef.current.step(-1);
      } else if (event.button === 4 && canGoForward(navHistoryRef.current)) {
        event.preventDefault();
        historyActionsRef.current.step(1);
      }
    };
    const onDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.target instanceof EventTarget && isTextField(event.target)) return;
      const isBackShortcut =
        event.key === "BrowserBack" ||
        (event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.key === "[") ||
        (event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowLeft") ||
        (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowLeft");
      const isForwardShortcut =
        event.key === "BrowserForward" ||
        (event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.key === "]") ||
        (event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowRight") ||
        (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowRight");
      if (isBackShortcut && canGoBack(navHistoryRef.current)) {
        event.preventDefault();
        historyActionsRef.current.step(-1);
      } else if (isForwardShortcut && canGoForward(navHistoryRef.current)) {
        event.preventDefault();
        historyActionsRef.current.step(1);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keydown", onDocumentKeyDown);
    };
  }, []);

  const reopenTab = (id: Tab) => {
    clearHoverVisual();
    reopening.current = id !== tab || activeCode !== null;
    setNavHistory(EMPTY_HISTORY);
    setJumpPopover(null);
    setTab(id);
  };
  const showFile = (nextPath: string, nextHunk = 0) => {
    clearHoverVisual();
    setNavHistory(EMPTY_HISTORY);
    setJumpPopover(null);
    setTab("files");
    setPath(nextPath);
    setHunkIndex(nextHunk);
  };
  const goToCode = (anchor: CodeAnchor) => {
    const target = fileOf(walk, anchor.path);
    if (!target) return openCodePlace({ kind: "code", path: anchor.path, line: anchor.line, endLine: anchor.endLine });
    const hunk = target.hunks.findIndex((each) => each.rows.some((row) => isWithin(row.newLine, anchor)));
    showFile(anchor.path, Math.max(0, hunk));
  };
  const showFinding = (id: string, where: "files" | "findings") => {
    setNavHistory(EMPTY_HISTORY);
    setJumpPopover(null);
    setFindingId(id);
    const target = findings.find((each) => each.id === id);
    if (where === "files" && target && fileOf(walk, target.at.path)) goToCode(target.at);
    else {
      if (target && !matchesFindingsFilter(target, findingsFilter)) setFindingsFilter("all");
      setTab("findings");
    }
  };
  const stepFinding = (step: 1 | -1) => {
    if (findings.length === 0) return;
    const pool = tab === "findings" && visibleFindings.length > 0 ? visibleFindings : findings;
    const index = pool.findIndex(({ id }) => id === findingId);
    const next = pool[(index + step + pool.length) % pool.length]!;
    showFinding(next.id, tab === "files" ? "files" : "findings");
  };
  const bulkTriage = (action: "keep-all" | "drop-nits") => {
    for (const change of findingsToBulkUpdate(findings, action)) {
      host.updateFinding(change.id, { decision: change.decision });
    }
  };
  const jumpToPost = () => {
    setNavHistory(EMPTY_HISTORY);
    setJumpPopover(null);
    if (tab !== "overview" && tab !== "findings" && tab !== "conversations") {
      setTab(findings.length > 0 || answers.length === 0 ? "findings" : "conversations");
    }
    requestAnimationFrame(() => {
      const panel = root.current?.querySelector<HTMLElement>(".post-panel");
      panel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      panel?.focus({ preventScroll: true });
    });
  };
  const toggleSelectedFindingDecision = () => {
    if (!reviewItem || !finding || finding.postedAs || (review?.posting && review.postProgress?.currentId === finding.id)) return;
    if (tab !== "findings" && tab !== "files") return;
    host.updateFinding(finding.id, { decision: finding.decision === "keep" ? "drop" : "keep" });
  };
  const editSelectedFinding = () => {
    if (!reviewItem || !finding || finding.postedAs || (review?.posting && review.postProgress?.currentId === finding.id)) return;
    if (tab !== "findings" && tab !== "files") return;
    setEditingFindingId(finding.id);
  };
  const stepHunk = (step: 1 | -1) => {
    const fileIndex = files.findIndex((each) => each.path === file?.path);
    const nextHunk = hunkIndex + step;
    if (file && nextHunk >= 0 && nextHunk < file.hunks.length) return setHunkIndex(nextHunk);
    const following = step === 1 ? files.slice(fileIndex + 1) : files.slice(0, Math.max(0, fileIndex)).reverse();
    const nextFile = following.find((each) => each.hunks.length > 0);
    if (nextFile) showFile(nextFile.path, step === 1 ? 0 : nextFile.hunks.length - 1);
  };
  const showStep = (index: number) => {
    setNavHistory(EMPTY_HISTORY);
    setJumpPopover(null);
    setStepIndex(index);
    setTab("flow");
    root.current?.focus({ preventScroll: true });
  };
  const stepTour = (step: 1 | -1) => setStepIndex((index) => Math.min(Math.max(index + step, 0), Math.max(walk.flow.length - 1, 0)));
  const [linesRevealed, noteLinesRevealed] = useReducer((count: number) => count + 1, 0);
  const find = useReviewFind({
    files,
    rowsShownOf: (shownFile) => hunkRowsShown(shownFile, shownContexts.get(`${item.id}:${shownFile.path}`) ?? null),
    openPath: file?.path ?? null,
    linesRevealed,
    showing: !activeCode && tab === "files",
    root,
    onOpen: (nextPath, nextHunk) => {
      if (!activeCode && tab === "files" && nextPath === file?.path && nextHunk === hunkIndex) return;
      scrolledByFind.current = true;
      showFile(nextPath, nextHunk);
    },
  });
  const openFind = () => {
    reopenTab("files");
    find.open();
  };

  const currentPlace = (): AskingAbout | null => {
    if (selection) return selection;
    if (activeCode) {
      const loaded = activeCodeLines.current;
      const start = activeCode.line;
      const end = activeCode.endLine ?? activeCode.line;
      const rows: DiffRow[] = loaded
        ? Array.from({ length: Math.max(1, end - start + 1) }, (_, offset) => ({
            kind: "context" as const,
            oldLine: null,
            newLine: start + offset,
            text: loaded[start + offset - 1] ?? "",
          }))
        : [{ kind: "context", oldLine: null, newLine: start, text: "" }];
      return { path: activeCode.path, rows };
    }
    if (tab === "flow" && walk.flow[stepIndex]) {
      const step = walk.flow[stepIndex]!;
      return { path: step.at.path, rows: excerptRows(fileOf(walk, step.at.path), step.excerpt).filter((row) => row.kind === "elided" || isWithin(row.newLine, step.at)) };
    }
    if (tab === "files" && file?.hunks[hunkIndex]) return { path: file.path, rows: file.hunks[hunkIndex]!.rows };
    if (tab === "findings" && finding) return placeOfFinding(finding);
    return null;
  };
  const placeOfFinding = (target: ReviewFinding): AskingAbout => ({
    findingId: target.id,
    path: target.at.path,
    rows: excerptRows(fileOf(walk, target.at.path), target.excerpt).filter((row) => row.kind === "elided" || isWithin(row.newLine, target.at)),
  });
  const askingLabel = (place: AskingAbout) => {
    const askedFinding = findings.find(({ id }) => id === place.findingId);
    return askedFinding ? `the finding "${askedFinding.title}" at ${selectionLabel(place)}` : selectionLabel(place);
  };
  const askAboutCurrentPlace = () => {
    const place = currentPlace();
    if (place && place.rows.length > 0) setAsking(place);
  };
  const openCurrentPlace = () => {
    const place = currentPlace();
    if (place) host.openInEditor(place.path, lineToOpen(place.rows));
  };
  const send = async (question: string, updatesReview: boolean) => {
    if (!asking) return;
    const askedFinding = findings.find(({ id }) => id === asking.findingId);
    const text = questionAbout(item, asking, askedFinding, question, updatesReview);
    if (!(await host.ask(text))) return;
    const updating = updatesReview ? ", and the agent updates the parts of the review it changes" : "";
    setSentNote(`Asked about ${askingLabel(asking)}. The answer comes in the chat${updating}.`);
    setAsking(null);
    setSelection(null);
    root.current?.focus();
  };

  const keyActions: Record<string, () => void> = {
    ArrowLeft: () => !activeCode && tab === "flow" && stepTour(-1),
    ArrowRight: () => !activeCode && tab === "flow" && stepTour(1),
    "[": () => canGoBack(navHistory) && applyHistory(stepHistory(navHistory, -1)),
    "]": () => canGoForward(navHistory) && applyHistory(stepHistory(navHistory, 1)),
    j: () => !activeCode && (tab === "findings" ? stepFinding(1) : stepHunk(1)),
    k: () => !activeCode && (tab === "findings" ? stepFinding(-1) : stepHunk(-1)),
    n: () => !activeCode && stepFinding(1),
    p: () => !activeCode && stepFinding(-1),
    f: () => {
      if (!showsChanges) return;
      reopenTab("files");
      requestAnimationFrame(() => filterField.current?.focus());
    },
    o: openCurrentPlace,
    a: askAboutCurrentPlace,
    x: () => !activeCode && toggleSelectedFindingDecision(),
    e: () => !activeCode && editSelectedFinding(),
    ...Object.fromEntries(shownTabs.map(({ id, key }) => [key, () => reopenTab(id)])),
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isTextField(event.target)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") {
      if (jumpPopover) {
        event.preventDefault();
        setJumpPopover(null);
        return;
      }
      if (selection || sentNote) {
        event.preventDefault();
        setSelection(null);
        setSentNote(null);
        return;
      }
      if (activeCode) {
        event.preventDefault();
        closeCodeView();
        return;
      }
    }
    const action = keyActions[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };
  const select = (next: LineSelection) => {
    setSelection(next);
    setSentNote(null);
  };

  const readyToPostCount = review
    ? review.findings.filter((each) => each.decision === "keep" && !each.postedAs && isCommentable(fileOf(review, each.at.path), each.at)).length +
      answers.filter((each) => each.decision === "keep" && !each.postedAs).length
    : 0;
  const postingDisplay = review?.posting ? describePostProgress(review.postProgress) : null;
  const postJumpLabel = postingDisplay
    ? postingDisplay.jumpLabel
    : review?.submittedAs && readyToPostCount === 0
      ? "Submitted ✓"
      : readyToPostCount > 0
        ? `Review & post (${readyToPostCount})`
        : "Review & post";

  const { primary } = keyLabels();
  const canJumpSymbols = Boolean(host.resolveSymbol);

  return (
    <ShownAgentEdits.Provider value={shownAgentEdits}>
      <CodeHoverContext.Provider value={canJumpSymbols ? handleHoverSymbol : null}>
        <div className="review" ref={root} tabIndex={-1} onKeyDown={onKeyDown}>
        <div className="review-bar">
          <div className="review-tabs" role="tablist" aria-label={reviewItem ? "Review" : "Tour"}>
            {shownTabs.map(({ id, label, key }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={!activeCode && tab === id}
                className={!activeCode && tab === id ? "selected" : ""}
                data-shortcut={key}
                onClick={() => reopenTab(id)}
              >
                {label}
                {id === "flow" && <span className="tab-count">{walk.flow.length}</span>}
                {id === "files" && <span className="tab-count">{walk.files.length}</span>}
                {id === "findings" && <span className="tab-count">{tabCountLabel(keptFindingsCount, findings.length)}</span>}
                {id === "conversations" && <span className="tab-count">{tabCountLabel(keptAnswersCount, answers.length)}</span>}
              </button>
            ))}
          </div>
          <span className="spacer" />
          {selection && (
            <span className="selection-actions">
              <span className="selection-label">{selectionLabel(selection)}</span>
              <button type="button" onClick={() => setAsking(selection)}>
                Ask (a)
              </button>
              <button type="button" onClick={() => host.openInEditor(selection.path, lineToOpen(selection.rows))}>
                {host.openInLabel} (o)
              </button>
            </span>
          )}
          {review?.pullRequest && (
            <button
              type="button"
              className={`post-jump${review.posting ? " posting" : readyToPostCount > 0 ? " has-items" : ""}${!review.posting && review.submittedAs && readyToPostCount === 0 ? " submitted" : ""}`}
              data-hint={hints.postJump}
              onClick={jumpToPost}
            >
              {postJumpLabel}
            </button>
          )}
          {tabShown.files && (
            <button type="button" className="review-find-trigger" data-hint={hints.reviewFind} data-shortcut={shortcutKeys().find} onClick={openFind}>
              Find
            </button>
          )}
          {fullscreen && (
            <button
              type="button"
              className="placement-toggle"
              data-hint={reviewItem ? hints.reviewPlacement : hints.tourPlacement}
              onClick={() => fullscreen.setFullscreen(!fullscreen.isFullscreen)}
            >
              {fullscreen.isFullscreen ? "Beside the chat" : "Full screen"}
            </button>
          )}
        </div>
        {!activeCode && tab === "files" && find.query !== null && <ReviewFindBar find={find} />}
        <div className="review-body">
          {activeCode ? (
            <CodeView
              itemId={item.id}
              walk={walk}
              showsChanges={showsChanges}
              place={activeCode}
              history={navHistory}
              selection={selection}
              onSelect={select}
              onJumpSymbol={(request) => void jumpToSymbol(request)}
              onBack={() => applyHistory(stepHistory(navHistory, -1))}
              onForward={() => applyHistory(stepHistory(navHistory, 1))}
              onBreadcrumb={(index) => applyHistory(jumpHistoryTo(navHistory, index))}
              onViewDiff={(diffPath) => showFile(diffPath)}
              onClose={closeCodeView}
              onLoadedLines={(loaded) => {
                activeCodeLines.current = loaded;
              }}
            />
          ) : (
            <>
              {tab === "overview" && reviewItem && (
                <Overview
                  item={reviewItem}
                  onStep={showStep}
                  onFinding={(id) => showFinding(id, "findings")}
                  onAnswer={(id) => {
                    setAnswerId(id);
                    setTab("conversations");
                  }}
                />
              )}
              {tab === "overview" && !isReviewItem(item) && <TourOverview tour={item.tour} onStep={showStep} />}
              {tab === "flow" && (
                <FlowTour
                  itemId={item.id}
                  walk={walk}
                  findings={findings}
                  shares={paneShares}
                  agentEdit={review?.agentEdit}
                  stepIndex={stepIndex}
                  onStep={setStepIndex}
                  selection={selection}
                  onSelect={select}
                  onJumpSymbol={canJumpSymbols ? (request) => void jumpToSymbol(request) : undefined}
                  onGoToCode={goToCode}
                  onFinding={reviewItem ? (id) => showFinding(id, "findings") : undefined}
                />
              )}
              {tab === "files" && (
                <ReviewSplit className="files-view" shares={paneShares}>
                  <FileList
                    files={files}
                    walk={walk}
                    findings={findings}
                    path={file?.path ?? null}
                    onPath={(next) => showFile(next)}
                    filterField={filterField}
                    matchCounts={find.matchCounts}
                  />
                  {file ? (
                    <FileDiff
                      key={file.path}
                      itemId={item.id}
                      walk={walk}
                      findings={findings}
                      findingCard={(target) =>
                        reviewItem && (
                          <FindingCard
                            key={target.id}
                            item={reviewItem}
                            finding={target}
                            selected={target.id === findingId}
                            showsCode={false}
                            editing={editingFindingId === target.id}
                            onEditingChange={(on) => setEditingFindingId(on ? target.id : null)}
                            selection={selection}
                            onSelect={select}
                            onFocusFinding={() => setFindingId(target.id)}
                            onAsk={() => setAsking(placeOfFinding(target))}
                          />
                        )
                      }
                      file={file}
                      hunkIndex={hunkIndex}
                      selection={selection}
                      onSelect={select}
                      onJumpSymbol={canJumpSymbols ? (request) => void jumpToSymbol(request) : undefined}
                      onRevealed={noteLinesRevealed}
                    />
                  ) : (
                    <p className="review-empty">No files changed.</p>
                  )}
                </ReviewSplit>
              )}
              {tab === "findings" && reviewItem && (
                <div className="findings-view">
                  {findings.length === 0 ? (
                    <p className="review-empty">The agent found nothing to comment on.</p>
                  ) : (
                    <>
                      <FindingsToolbar
                        findings={findings}
                        filter={findingsFilter}
                        onFilter={setFindingsFilter}
                        onKeepAll={() => bulkTriage("keep-all")}
                        onDropNits={() => bulkTriage("drop-nits")}
                      />
                      {visibleFindings.length === 0 ? (
                        <div className="findings-filter-empty">
                          <p>No findings match this filter.</p>
                          <button type="button" className="card-action" onClick={() => setFindingsFilter("all")}>
                            Show all findings
                          </button>
                        </div>
                      ) : (
                        visibleFindings.map((each) => (
                          <FindingCard
                            key={each.id}
                            item={reviewItem}
                            finding={each}
                            selected={each.id === findingId}
                            showsCode
                            editing={editingFindingId === each.id}
                            onEditingChange={(on) => setEditingFindingId(on ? each.id : null)}
                            selection={selection}
                            onSelect={select}
                            onJumpSymbol={canJumpSymbols ? (request) => void jumpToSymbol(request) : undefined}
                            onFocusFinding={() => setFindingId(each.id)}
                            onGoToCode={() => goToCode(each.at)}
                            onAsk={() => setAsking(placeOfFinding(each))}
                          />
                        ))
                      )}
                    </>
                  )}
                  <PostPanel key={reviewItem.id} item={reviewItem} />
                </div>
              )}
              {tab === "conversations" && reviewItem && (
                <div className="findings-view">
                  {answers.map((each) => (
                    <AnswerCard key={each.id} item={reviewItem} answer={each} selected={each.id === answerId} />
                  ))}
                  <PostPanel key={reviewItem.id} item={reviewItem} />
                </div>
              )}
            </>
          )}
        </div>
        {hoverTip && !jumpPopover && (
          <div
            className={`symbol-hover-tip${hoverTip.summary.jumpable ? " jumpable" : " muted"}`}
            role="tooltip"
            style={{ left: `${hoverTip.x}px`, top: `${hoverTip.y}px` }}
          >
            <div className="symbol-hover-head">
              <span className="symbol-hover-badge">{hoverTip.summary.badge}</span>
              <span className="symbol-hover-location">{hoverTip.summary.location}</span>
            </div>
            {hoverTip.summary.preview && <code className="symbol-hover-preview">{hoverTip.summary.preview}</code>}
          </div>
        )}
        {jumpPopover && (
          <SymbolJumpPopover
            state={jumpPopover}
            onPick={(target) => openCodePlace({ kind: "code", path: target.path, line: target.line, endLine: target.endLine, symbol: jumpPopover.symbol })}
            onClose={() => {
              setJumpPopover(null);
              root.current?.focus({ preventScroll: true });
            }}
          />
        )}
        {asking && (
          <AskAboutLines
            label={askingLabel(asking)}
            canUpdateReview={reviewItem !== null}
            onSend={send}
            onClose={() => {
              setAsking(null);
              root.current?.focus();
            }}
          />
        )}
        {sentNote && (
          <div className="review-sent" role="status">
            {sentNote}
            {fullscreen?.isFullscreen && (
              <button type="button" className="link" onClick={() => fullscreen.setFullscreen(false)}>
                Show the chat
              </button>
            )}
          </div>
        )}
        <footer className="review-keys" aria-hidden="true">
          <kbd>1</kbd>–<kbd>{shownTabs.length}</kbd> tabs
          {activeCode ? (
            <>
              {" · "}
              <kbd>{primary}click</kbd> jump to definition · <kbd>[</kbd>/<kbd>]</kbd> back/forward · click line numbers (⇧ to extend), then <kbd>a</kbd> ask or <kbd>o</kbd> open · <kbd>Esc</kbd> close
            </>
          ) : (
            <>
              {tab === "overview" && (
                <>
                  {" · "}
                  {reviewItem ? "click any step or finding to jump" : "click any step to start the tour"}
                </>
              )}
              {tab === "flow" && (
                <>
                  {" · "}
                  <kbd>←</kbd>/<kbd>→</kbd> steps · <kbd>{primary}click</kbd> jump · click line numbers (⇧ to extend), then <kbd>a</kbd> ask or <kbd>o</kbd> open
                </>
              )}
              {tab === "files" && (
                <>
                  {" · "}
                  <kbd>j</kbd>/<kbd>k</kbd> changes · <kbd>f</kbd> filter files · <kbd>{shortcutKeys().find}</kbd> find · <kbd>{primary}click</kbd> jump
                  {reviewItem && (
                    <>
                      {" · "}
                      <kbd>n</kbd>/<kbd>p</kbd> findings · <kbd>x</kbd> keep/drop · <kbd>e</kbd> edit
                    </>
                  )}
                  {" · "}
                  <kbd>a</kbd> ask · <kbd>o</kbd> open
                </>
              )}
              {tab === "findings" && reviewItem && (
                <>
                  {" · "}
                  <kbd>j</kbd>/<kbd>k</kbd> or <kbd>n</kbd>/<kbd>p</kbd> findings · <kbd>x</kbd> keep/drop · <kbd>e</kbd> edit · <kbd>{primary}click</kbd> jump · <kbd>a</kbd> ask · <kbd>o</kbd> open
                </>
              )}
              {tab === "conversations" && reviewItem && (
                <>
                  {" · "}choose Keep or Drop for each reply, then post to the pull request
                </>
              )}
            </>
          )}
        </footer>
        </div>
      </CodeHoverContext.Provider>
    </ShownAgentEdits.Provider>
  );
}
