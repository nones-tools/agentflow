import { useEffect, useRef, useState, type RefObject } from "react";
import {
  hasMeaningfulValue,
  type ActivityEvent,
  type Agent,
  type BoardData,
  type BoardTaskDetail,
  type Bootstrap,
  type HistoryMessage,
  type HistoryMeta,
  type RunDetail,
  type RunTasks,
} from "./model";
import {
  absoluteTime,
  clockTime,
  count,
  relativeTime,
  titleCase,
} from "./format";
import {
  ActivityList,
  BoardTaskRow,
  type PagedView,
  type ResourceView,
} from "./sections";
import {
  Icon,
  KeyValue,
  Projection,
  Skeleton,
  StateBlock,
  StatusDot,
  StatusPill,
  TabPanel,
  Tabs,
  Tag,
} from "./ui";

export interface HistoryView extends PagedView<HistoryMessage> {
  meta: HistoryMeta | undefined;
}

export interface InspectorProps {
  run: RunDetail | null;
  agents: Agent[];
  selectedAgent: Agent | null;
  selectedAgentId: string | null;
  onSelectAgent: (id: string) => void;
  tab: string;
  onTabChange: (tab: string) => void;
  onClose: () => void;
  headRef?: RefObject<HTMLDivElement | null>;
  activity: PagedView<ActivityEvent>;
  history: HistoryView;
  board: ResourceView<BoardData>;
  runTasks: ResourceView<RunTasks>;
  agentTasks: ResourceView<RunTasks>;
  boardTask: ResourceView<BoardTaskDetail>;
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
  onClearTask: () => void;
  bootstrap: Bootstrap | null;
  online: boolean;
  lastUpdated: number | null;
  now: number;
}

const TAB_IDS = ["conversation", "activity", "details"];

export function Inspector(props: InspectorProps) {
  const {
    run,
    agents,
    selectedAgent,
    onSelectAgent,
    tab,
    onTabChange,
    onClose,
    headRef,
    board,
    selectedTaskId,
    onSelectTask,
    runTasks,
    agentTasks,
    activity,
  } = props;
  const linkedCount = selectedAgent
    ? agentTasks.data?.tasks.length
    : runTasks.data?.tasks.length;
  const taskCount =
    linkedCount ??
    (board.data?.state === "available" ? board.data.tasks.length : 0);
  const activeTab = TAB_IDS.includes(tab) ? tab : "conversation";
  const showActivity =
    activity.items.length > 0 || activity.error !== null || tab === "activity";
  const hasTaskContent =
    taskCount > 0 ||
    selectedTaskId !== null ||
    agentTasks.error !== null ||
    runTasks.error !== null ||
    board.error !== null;
  const index = selectedAgent
    ? agents.findIndex((agent) => agent.id === selectedAgent.id)
    : -1;
  const previous = index > 0 ? agents[index - 1] : undefined;
  const next =
    index >= 0 && index < agents.length - 1 ? agents[index + 1] : undefined;

  return (
    <aside className="inspector" aria-label="Step inspector">
      <div className="inspector-head" ref={headRef} tabIndex={-1}>
        <div className="inspector-title-row">
          <span className="eyebrow">Step</span>
          <div className="inspector-head-actions">
            <div className="agent-stepper">
              <button
                type="button"
                className="icon-button"
                aria-label="Previous agent"
                disabled={!previous}
                onClick={() => previous && onSelectAgent(previous.id)}
              >
                <span className="flip">
                  <Icon name="chevron" size={13} />
                </span>
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="Next agent"
                disabled={!next}
                onClick={() => next && onSelectAgent(next.id)}
              >
                <Icon name="chevron" size={13} />
              </button>
            </div>
            <button
              type="button"
              className="icon-button inspector-close"
              aria-label="Close inspector"
              onClick={onClose}
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        </div>
        {run ? (
          <label className="agent-select">
            <span className="sr-only">Select agent</span>
            <select
              value={selectedAgent?.id ?? ""}
              disabled={agents.length === 0}
              onChange={(event) => {
                if (event.target.value) onSelectAgent(event.target.value);
              }}
            >
              {agents.length === 0 ? <option value="">No steps</option> : null}
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.id} · {agent.status}
                </option>
              ))}
            </select>
            <Icon name="chevron" size={13} />
          </label>
        ) : (
          <p className="muted small">No run selected.</p>
        )}
        {selectedAgent ? (
          <div className="agent-summary">
            <StatusPill status={selectedAgent.status} />
            <span className="mono">
              {selectedAgent.phaseId ?? selectedAgent.waveId}
            </span>
            <span className="mono">{count(selectedAgent.turns, "turn")}</span>
            {selectedAgent.model ? (
              <span className="mono muted">{selectedAgent.model}</span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="inspector-tabs">
        <Tabs
          idPrefix="inspector"
          ariaLabel="Inspector panels"
          value={activeTab}
          onChange={onTabChange}
          items={[
            { id: "conversation", label: "Conversation" },
            ...(showActivity ? [{ id: "activity", label: "Activity" }] : []),
            { id: "details", label: "Details" },
          ]}
        />
      </div>

      <div className="inspector-body" aria-busy={props.history.loading}>
        <TabPanel id="conversation" activeId={activeTab} idPrefix="inspector">
          <ConversationPanel
            agent={selectedAgent}
            history={props.history}
            now={props.now}
            active={activeTab === "conversation"}
          />
        </TabPanel>
        {showActivity ? (
          <TabPanel id="activity" activeId={activeTab} idPrefix="inspector">
            <AgentActivityPanel
              run={run}
              agent={selectedAgent}
              activity={props.activity}
              onSelectAgent={onSelectAgent}
            />
          </TabPanel>
        ) : null}
        <TabPanel id="details" activeId={activeTab} idPrefix="inspector">
          <InspectorDetails
            {...props}
            run={run}
            selectedAgent={selectedAgent}
            hasTaskContent={hasTaskContent}
            taskCount={taskCount}
          />
        </TabPanel>
      </div>
    </aside>
  );
}

function ConversationPanel({
  agent,
  history,
  now,
  active,
}: {
  agent: Agent | null;
  history: HistoryView;
  now: number;
  active: boolean;
}) {
  const endRef = useRef<HTMLDivElement>(null);
  const scrolledFor = useRef<string | null>(null);

  useEffect(() => {
    if (!agent || history.loading || !active) return;
    if (scrolledFor.current === agent.id) return;
    scrolledFor.current = agent.id;
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [agent, history.loading, history.items.length, active]);

  useEffect(() => {
    if (!agent) scrolledFor.current = null;
  }, [agent]);

  if (!agent) {
    return (
      <StateBlock
        kind="empty"
        title="No agent selected"
        detail="Select an agent from the wave timeline, agent view, or the selector above."
      />
    );
  }
  const meta = history.meta;
  if (meta?.state === "unavailable") {
    return (
      <StateBlock
        kind="empty"
        title="Conversation unavailable"
        detail={
          meta.reason ??
          "The provider did not expose visible conversation history."
        }
      />
    );
  }
  if (meta?.state === "error" && history.items.length === 0) {
    return (
      <StateBlock
        kind="error"
        title="Conversation unavailable"
        detail={meta.reason ?? "The provider history could not be read."}
        actionLabel="Retry"
        onAction={history.retry}
      />
    );
  }
  if (history.loading && history.items.length === 0) {
    return <Skeleton lines={6} />;
  }
  if (history.error && history.items.length === 0) {
    return (
      <StateBlock
        kind="error"
        title="Conversation could not be loaded"
        detail={history.error}
        actionLabel="Retry"
        onAction={history.retry}
      />
    );
  }
  if (history.items.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title="No visible messages"
        detail={
          meta?.reason ??
          (agent.status === "running"
            ? "The provider has not recorded a visible turn yet."
            : "The provider recorded no user-visible conversation for this step.")
        }
      />
    );
  }

  return (
    <div className="conversation">
      <div className="history-meta">
        <span className="mono">
          {meta?.provider ?? agent.adapter}
          {meta?.sessionId ? ` · ${meta.sessionId.slice(0, 12)}` : ""}
        </span>
        {meta?.reasoning.present ? (
          <Tag tone="neutral">
            reasoning {meta.reasoning.parts}
            {meta.reasoning.reportedTokens !== undefined
              ? ` · ${meta.reasoning.reportedTokens} tokens`
              : ""}
          </Tag>
        ) : null}
        {meta?.truncated ? <Tag tone="warn">truncated</Tag> : null}
        {meta?.hasOmissions ? <Tag tone="warn">omissions</Tag> : null}
      </div>
      {history.hasMore ? (
        <button
          type="button"
          className="button small load-earlier"
          onClick={history.loadMore}
          disabled={history.loadingMore}
        >
          {history.loadingMore ? "Loading" : "Load earlier messages"}
        </button>
      ) : null}
      <ol className="message-list">
        {history.items.map((message) => (
          <MessageRow key={message.id} message={message} now={now} />
        ))}
      </ol>
      <div ref={endRef} />
      {history.error && history.items.length > 0 ? (
        <p className="inline-error" role="alert">
          {history.error}
        </p>
      ) : null}
    </div>
  );
}

function isCompleteState(state: string): boolean {
  return (
    state === "included" ||
    state === "complete" ||
    state === "completed" ||
    state === "ok" ||
    state === "available"
  );
}

function MessageRow({
  message,
  now,
}: {
  message: HistoryMessage;
  now: number;
}) {
  const reasoningParts = message.parts.filter(
    (part) => part.kind === "reasoning",
  );
  const toolParts = message.parts.filter((part) => part.kind === "tool");
  const otherParts = message.parts.filter(
    (part) =>
      part.kind !== "text" && part.kind !== "reasoning" && part.kind !== "tool",
  );
  const roleLabel =
    message.role === "assistant"
      ? "Agent"
      : message.role === "user"
        ? "Operator"
        : message.role === "system"
          ? "System"
          : titleCase(message.role);
  return (
    <li className={`message role-${message.role}`}>
      <div className="message-head">
        <span className="message-role">{roleLabel}</span>
        <span className="mono muted" title={absoluteTime(message.at)}>
          {message.at === undefined ? "—" : clockTime(message.at)}
          {message.at !== undefined
            ? ` · ${relativeTime(message.at, now)}`
            : ""}
        </span>
        {message.model ? (
          <span className="mono muted">{message.model}</span>
        ) : null}
        {message.textState && !isCompleteState(message.textState) ? (
          <Tag tone="warn">{message.textState}</Tag>
        ) : null}
      </div>
      {message.text ? <p className="message-text">{message.text}</p> : null}
      {toolParts.length > 0 ||
      reasoningParts.length > 0 ||
      otherParts.length > 0 ? (
        <div className="message-parts">
          {toolParts.map((part) => (
            <span className="part-chip" key={part.id} title={part.text}>
              <Icon name="terminal" size={12} />
              {part.name ?? part.type ?? "tool"}
              {part.status ? (
                <span className="part-status">{part.status}</span>
              ) : null}
            </span>
          ))}
          {reasoningParts.length > 0 ? (
            <span className="part-chip is-reasoning">
              reasoning ×{reasoningParts.length}
            </span>
          ) : null}
          {otherParts.map((part) => (
            <span className="part-chip" key={part.id}>
              {part.name ?? part.kind}
            </span>
          ))}
        </div>
      ) : null}
      {message.omissions.length > 0 ? (
        <p className="omission-note">omitted: {message.omissions.join(", ")}</p>
      ) : null}
      {message.usage ? (
        <p className="message-usage mono">
          {Object.entries(message.usage)
            .map(([key, value]) => `${key} ${value}`)
            .join(" · ")}
        </p>
      ) : null}
    </li>
  );
}

function AgentActivityPanel({
  run,
  agent,
  activity,
  onSelectAgent,
}: {
  run: RunDetail | null;
  agent: Agent | null;
  activity: PagedView<ActivityEvent>;
  onSelectAgent: (id: string) => void;
}) {
  const [mode, setMode] = useState<"agent" | "run">("agent");
  const [errorsOnly, setErrorsOnly] = useState(false);

  useEffect(() => {
    setMode("agent");
    setErrorsOnly(false);
  }, [agent?.id, run?.id]);

  if (!run) {
    return (
      <StateBlock
        kind="empty"
        title="No run selected"
        detail="Select a run to inspect its activity."
      />
    );
  }
  if (activity.loading && activity.items.length === 0) {
    return <Skeleton lines={5} />;
  }
  if (activity.error && activity.items.length === 0) {
    return (
      <StateBlock
        kind="error"
        title="Activity unavailable"
        detail={activity.error}
        actionLabel="Retry"
        onAction={activity.retry}
      />
    );
  }
  const agentEvents = agent
    ? activity.items.filter((event) => event.agentId === agent.id)
    : [];
  const source = mode === "agent" ? agentEvents : activity.items;
  const events = errorsOnly
    ? source.filter((event) => event.level === "error")
    : source;

  return (
    <div className="agent-activity">
      <div className="activity-controls">
        <div className="segmented" role="group" aria-label="Activity scope">
          <button
            type="button"
            className={mode === "agent" ? "is-active" : ""}
            aria-pressed={mode === "agent"}
            disabled={!agent}
            onClick={() => setMode("agent")}
          >
            This agent
          </button>
          <button
            type="button"
            className={mode === "run" ? "is-active" : ""}
            aria-pressed={mode === "run"}
            onClick={() => setMode("run")}
          >
            Whole run
          </button>
        </div>
        <button
          type="button"
          className={`filter-toggle${errorsOnly ? " is-active" : ""}`}
          aria-pressed={errorsOnly}
          onClick={() => setErrorsOnly((value) => !value)}
        >
          Errors
        </button>
        <span className="activity-count mono">
          {count(events.length, "event")}
        </span>
      </div>
      {mode === "agent" &&
      agentEvents.length === 0 &&
      activity.items.length > 0 ? (
        <StateBlock
          kind="empty"
          title="No events for this agent"
          detail="The run has activity, but none of the loaded events name this agent."
          actionLabel="Show whole run"
          onAction={() => setMode("run")}
        />
      ) : (
        <ActivityList
          events={events}
          onSelectAgent={onSelectAgent}
          compact
          emptyTitle={errorsOnly ? "No error events" : "No activity"}
          emptyDetail={
            errorsOnly
              ? "The loaded activity has no error-level events."
              : "No persisted events match this scope."
          }
        />
      )}
      {activity.hasMore ? (
        <button
          type="button"
          className="button small load-more"
          onClick={activity.loadMore}
          disabled={activity.loadingMore}
        >
          {activity.loadingMore ? "Loading" : "Load more events"}
        </button>
      ) : null}
    </div>
  );
}

function ConfigPanel({
  run,
  agent,
  now,
}: {
  run: RunDetail | null;
  agent: Agent | null;
  now: number;
}) {
  if (!run) {
    return (
      <StateBlock
        kind="empty"
        title="No run selected"
        detail="Select a run to inspect its configuration."
      />
    );
  }
  if (!agent) {
    return (
      <StateBlock
        kind="empty"
        title="No agent selected"
        detail="Select an agent to inspect its persisted step configuration."
      />
    );
  }
  return (
    <div className="config-panel">
      <dl className="kv-grid is-single">
        <KeyValue label="Agent" mono>
          {agent.id}
        </KeyValue>
        <KeyValue label="Step" mono>
          {agent.stepId}
        </KeyValue>
        <KeyValue label="Kind" mono>
          {agent.kind}
        </KeyValue>
        <KeyValue label="Status">
          <StatusPill status={agent.status} />
        </KeyValue>
        <KeyValue label="Phase" mono>
          {agent.phaseId ?? agent.waveId}
        </KeyValue>
        <KeyValue label="Adapter" mono>
          {agent.adapter}
        </KeyValue>
        {agent.profileId ? (
          <KeyValue label="Profile" mono>
            {agent.profileId}
          </KeyValue>
        ) : null}
        {agent.model ? (
          <KeyValue label="Model" mono>
            {agent.model}
          </KeyValue>
        ) : null}
        <KeyValue label="Turns" mono>
          {agent.turns}
        </KeyValue>
        {agent.attempts !== undefined && agent.attempts > 0 ? (
          <KeyValue label="Attempts" mono>
            {agent.attempts}
          </KeyValue>
        ) : null}
        {agent.session ? (
          <KeyValue label="Session" mono>
            {agent.session.slice(0, 24)}
          </KeyValue>
        ) : null}
        {agent.startedAt !== undefined ? (
          <KeyValue label="Started" title={absoluteTime(agent.startedAt)}>
            {relativeTime(agent.startedAt, now)}
          </KeyValue>
        ) : null}
        {agent.finishedAt !== undefined ? (
          <KeyValue label="Finished" title={absoluteTime(agent.finishedAt)}>
            {relativeTime(agent.finishedAt, now)}
          </KeyValue>
        ) : null}
      </dl>
      {agent.reason ? (
        <div className="config-block">
          <h3 className="config-title">Reason</h3>
          <p className="small">{agent.reason}</p>
        </div>
      ) : null}
      {agent.blocker ? (
        <div className="config-block">
          <h3 className="config-title">Blocker</h3>
          <p className="small error-text">{agent.blocker}</p>
        </div>
      ) : null}
      {agent.counts ? (
        <details className="config-details">
          <summary>Step counts</summary>
          <Projection value={agent.counts} maxDepth={3} />
        </details>
      ) : null}
      {hasMeaningfulValue(run.config) ? (
        <details className="config-details">
          <summary>Run configuration</summary>
          <Projection value={run.config} maxDepth={4} />
        </details>
      ) : null}
      {hasMeaningfulValue(agent.raw) ? (
        <details className="config-details">
          <summary>Step record</summary>
          <Projection value={agent.raw} maxDepth={3} />
        </details>
      ) : null}
    </div>
  );
}

function TasksPanel({
  linked,
  linkedLabel,
  board,
  detail,
  selectedTaskId,
  onSelectTask,
  onClearTask,
}: {
  linked: ResourceView<RunTasks>;
  linkedLabel: string;
  board: ResourceView<BoardData>;
  detail: ResourceView<BoardTaskDetail>;
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
  onClearTask: () => void;
}) {
  if (selectedTaskId) {
    return (
      <TaskDetail
        id={selectedTaskId}
        detail={detail}
        onClearTask={onClearTask}
      />
    );
  }
  const linkedTasks =
    linked.data?.state === "available" ? linked.data.tasks : [];
  const readyTasks = board.data?.state === "available" ? board.data.tasks : [];
  if (
    linked.loading &&
    linked.data === null &&
    board.loading &&
    board.data === null
  ) {
    return <Skeleton lines={5} />;
  }
  if (
    linked.error &&
    linked.data === null &&
    board.error &&
    board.data === null
  ) {
    return (
      <StateBlock
        kind="error"
        title="Tasks unavailable"
        detail={linked.error}
        actionLabel="Retry"
        onAction={linked.retry}
      />
    );
  }
  if (linkedTasks.length > 0) {
    return (
      <div className="board-list">
        <p className="panel-note mono">
          {count(linkedTasks.length, "task")} · {linkedLabel}
        </p>
        {linkedTasks.map((task) => (
          <BoardTaskRow
            key={task.id}
            task={task}
            selected={false}
            onSelect={onSelectTask}
          />
        ))}
        {readyTasks.length > 0 ? (
          <details className="config-details">
            <summary>Ready board · {readyTasks.length}</summary>
            <div className="board-list">
              {readyTasks.map((task) => (
                <BoardTaskRow
                  key={task.id}
                  task={task}
                  selected={false}
                  onSelect={onSelectTask}
                />
              ))}
            </div>
          </details>
        ) : null}
      </div>
    );
  }
  if (linked.data?.state === "unavailable" && readyTasks.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title="Linked tasks unavailable"
        detail={
          linked.data.reason ??
          "This run has no linked board projection in this workspace."
        }
      />
    );
  }
  if (board.loading && board.data === null) return <Skeleton lines={4} />;
  if (readyTasks.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title="No ready tasks"
        detail="No linked tasks or ready board issues were found for this workspace."
      />
    );
  }
  return (
    <div className="board-list">
      <p className="panel-note mono">
        {count(readyTasks.length, "task")} · ready board
      </p>
      {linked.error ? (
        <p className="inline-error" role="alert">
          Linked tasks unavailable: {linked.error}
        </p>
      ) : null}
      {readyTasks.map((task) => (
        <BoardTaskRow
          key={task.id}
          task={task}
          selected={false}
          onSelect={onSelectTask}
        />
      ))}
    </div>
  );
}

function TaskDetail({
  id,
  detail,
  onClearTask,
}: {
  id: string;
  detail: ResourceView<BoardTaskDetail>;
  onClearTask: () => void;
}) {
  return (
    <div className="task-detail">
      <button
        type="button"
        className="button small back-button"
        onClick={onClearTask}
      >
        <span className="flip">
          <Icon name="chevron" size={12} />
        </span>
        All tasks
      </button>
      {detail.loading && detail.data === null ? <Skeleton lines={5} /> : null}
      {detail.error && detail.data === null ? (
        <StateBlock
          kind="error"
          title="Task could not be loaded"
          detail={detail.error}
          actionLabel="Retry"
          onAction={detail.retry}
        />
      ) : null}
      {detail.data?.state === "unavailable" ? (
        <StateBlock
          kind="empty"
          title="Task unavailable"
          detail={detail.data.reason ?? `Issue ${id} is not available.`}
        />
      ) : null}
      {detail.data?.task ? (
        <>
          <div className="task-head">
            <span className="mono muted">{detail.data.task.id}</span>
            <div className="task-tags">
              <Tag tone="neutral">{detail.data.task.status}</Tag>
              {detail.data.task.priority ? (
                <Tag tone="accent">{detail.data.task.priority}</Tag>
              ) : null}
              {detail.data.task.type ? (
                <Tag>{detail.data.task.type}</Tag>
              ) : null}
            </div>
          </div>
          <h2 className="task-title">{detail.data.task.title}</h2>
          {detail.data.task.assignee ? (
            <p className="small muted">Assignee {detail.data.task.assignee}</p>
          ) : null}
          {detail.data.task.description ? (
            <p className="task-description">{detail.data.task.description}</p>
          ) : null}
          {detail.data.task.blockedBy.length > 0 ? (
            <div className="task-deps">
              <span className="config-title">Blocked by</span>
              <div className="tag-row">
                {detail.data.task.blockedBy.map((dependency) => (
                  <Tag key={dependency} tone="bad">
                    {dependency}
                  </Tag>
                ))}
              </div>
            </div>
          ) : null}
          {detail.data.task.dependencies.length > 0 ? (
            <div className="task-deps">
              <span className="config-title">Dependencies</span>
              <div className="tag-row">
                {detail.data.task.dependencies.map((dependency) => (
                  <Tag key={dependency}>{dependency}</Tag>
                ))}
              </div>
            </div>
          ) : null}
          <details className="config-details">
            <summary>Issue record</summary>
            <Projection value={detail.data.task.raw} maxDepth={4} />
          </details>
        </>
      ) : null}
    </div>
  );
}

function InspectorDetails(
  props: InspectorProps & { hasTaskContent: boolean; taskCount: number },
) {
  const { run, selectedAgent, board, runTasks, agentTasks, selectedTaskId } =
    props;
  return (
    <div className="inspector-details">
      {selectedAgent ? (
        <ConfigPanel run={run} agent={selectedAgent} now={props.now} />
      ) : null}
      {props.hasTaskContent ? (
        <div className="inspector-section">
          <h3 className="config-title">
            Tasks
            {props.taskCount > 0 ? ` · ${props.taskCount}` : ""}
          </h3>
          <TasksPanel
            linked={selectedAgent ? agentTasks : runTasks}
            linkedLabel={
              selectedAgent
                ? `linked to ${selectedAgent.id}`
                : "linked to this run"
            }
            board={board}
            detail={props.boardTask}
            selectedTaskId={selectedTaskId}
            onSelectTask={props.onSelectTask}
            onClearTask={props.onClearTask}
          />
        </div>
      ) : null}
      <InspectorDiagnostics
        {...props}
        run={run}
        selectedAgent={selectedAgent}
      />
    </div>
  );
}

function InspectorDiagnostics({
  run,
  activity,
  history,
  board,
  selectedAgent,
  bootstrap,
  online,
  lastUpdated,
  now,
}: InspectorProps) {
  if (!run) {
    return (
      <StateBlock
        kind="empty"
        title="No run selected"
        detail="Select a run to inspect diagnostics."
      />
    );
  }
  const artifactIssues = run.artifacts.filter(
    (artifact) => artifact.state === "missing" || artifact.state === "invalid",
  );
  const problems: Array<[string, string, () => void]> = [];
  if (activity.error)
    problems.push(["Activity", activity.error, activity.retry]);
  if (history.error) problems.push(["History", history.error, history.retry]);
  if (board.error) problems.push(["Board", board.error, board.retry]);
  return (
    <div className="inspector-diagnostics">
      <dl className="kv-grid is-single">
        <KeyValue label="API" mono>
          <StatusDot status={online ? "succeeded" : "failed"} />
          {online ? " online" : " offline"}
        </KeyValue>
        {lastUpdated ? (
          <KeyValue label="Last refresh" title={absoluteTime(lastUpdated)}>
            {relativeTime(lastUpdated, now)}
          </KeyValue>
        ) : null}
        {bootstrap?.demo.enabled ? (
          <KeyValue label="Demo fixture" mono>
            yes
          </KeyValue>
        ) : null}
        <KeyValue label="Run status">
          <StatusPill status={run.status} />
        </KeyValue>
        {history.meta ? (
          <KeyValue label="History state" mono>
            {history.meta.state}
          </KeyValue>
        ) : null}
        {activity.items.length > 0 ? (
          <KeyValue label="Activity" mono>
            {activity.items.length} loaded
          </KeyValue>
        ) : null}
        {board.data ? (
          <KeyValue label="Board" mono>
            {board.data.state}
          </KeyValue>
        ) : null}
        <KeyValue label="Presentation" mono>
          {run.presentation?.layout ?? "generic"} ·{" "}
          {run.presentation?.sections?.length ?? 0} sections
        </KeyValue>
        {selectedAgent ? (
          <KeyValue label="Selected agent" mono>
            {selectedAgent.id}
          </KeyValue>
        ) : null}
      </dl>
      {run.error ? (
        <div className="alert alert-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{run.error}</span>
        </div>
      ) : null}
      {run.lifecycleReason && run.lifecycleReason !== run.error ? (
        <div className="config-block">
          <h3 className="config-title">Lifecycle</h3>
          <p className="small muted">{run.lifecycleReason}</p>
        </div>
      ) : null}
      {problems.length > 0 ? (
        <div className="config-block">
          <h3 className="config-title">Resource errors</h3>
          <ul className="problem-list">
            {problems.map(([label, message, retry]) => (
              <li key={label}>
                <div>
                  <span className="mono">{label}</span>
                  <p className="small muted">{message}</p>
                </div>
                <button type="button" className="button small" onClick={retry}>
                  Retry
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {artifactIssues.length > 0 ? (
        <div className="config-block">
          <h3 className="config-title">Artifact problems</h3>
          <ul className="issue-list">
            {artifactIssues.map((artifact) => (
              <li key={artifact.id}>
                <Tag tone="bad">{artifact.state}</Tag>
                <span className="mono">{artifact.id}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {bootstrap && bootstrap.modules.length > 0 ? (
        <div className="config-block">
          <h3 className="config-title">Modules</h3>
          <ul className="module-list">
            {bootstrap.modules.map((module) => (
              <li key={module.id}>
                <span className="mono">{module.id}</span>
                <span className="muted">{module.title}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {hasMeaningfulValue(run.raw) ? (
        <details className="config-details">
          <summary>Run detail record</summary>
          <Projection value={run.raw} maxDepth={4} />
        </details>
      ) : null}
    </div>
  );
}
