import { useEffect, useState } from "react";
import {
  firstLine,
  goalFromAgent,
  hasMeaningfulValue,
  normalizeModulePayload,
  prioritizeAgents,
  runStepProgress,
  type ActivityEvent,
  type Agent,
  type Artifact,
  type BoardData,
  type BoardTask,
  type Bootstrap,
  type Goal,
  type ModuleInfo,
  type PresentationSection,
  type RunDetail,
  type RunTasks,
  type Wave,
} from "./model";
import {
  absoluteTime,
  clockTime,
  count,
  humanizeIdentifier,
  percent,
  relativeTime,
  shortId,
  titleCase,
} from "./format";
import { useResource } from "./hooks";
import {
  Icon,
  KeyValue,
  Projection,
  Skeleton,
  StateBlock,
  StatusDot,
  StatusPill,
  Tag,
  agentStatusLabel,
} from "./ui";

export interface PagedView<T> {
  items: T[];
  error: string | null;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  loadMore: () => void;
  retry: () => void;
}

export interface ResourceView<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  retry: () => void;
}

export function OverviewSection({ run, now }: { run: RunDetail; now: number }) {
  const counts = new Map<string, number>();
  for (const agent of run.agents) {
    counts.set(agent.status, (counts.get(agent.status) ?? 0) + 1);
  }
  const total = run.agents.length;
  const distribution = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return (
    <div className="overview">
      <dl className="kv-grid">
        <KeyValue label="Strategy" mono>
          {run.strategy}
        </KeyValue>
        <KeyValue label="Adapter" mono>
          {run.config.adapter || run.adapter}
        </KeyValue>
        {run.config.profileId ? (
          <KeyValue label="Profile" mono>
            {run.config.profileId}
          </KeyValue>
        ) : null}
        {run.config.model ? (
          <KeyValue label="Model" mono>
            {run.config.model}
          </KeyValue>
        ) : null}
        {run.project?.name || run.project?.id || run.project?.dir ? (
          <KeyValue label="Project" mono>
            {run.project?.name ?? run.project?.id ?? run.project?.dir}
          </KeyValue>
        ) : null}
        <KeyValue label="Created" title={absoluteTime(run.createdAt)}>
          {relativeTime(run.createdAt, now)}
        </KeyValue>
        <KeyValue label="Updated" title={absoluteTime(run.updatedAt)}>
          {relativeTime(run.updatedAt, now)}
        </KeyValue>
        {run.revision !== undefined ? (
          <KeyValue label="Revision" mono>
            {run.revision}
          </KeyValue>
        ) : null}
        {run.config.maxConcurrent !== undefined ? (
          <KeyValue label="Concurrency" mono>
            {`${run.activeTurns ?? 0} / ${run.config.maxConcurrent}`}
          </KeyValue>
        ) : null}
      </dl>
      <div className="distribution">
        <div className="distribution-head">
          <span>Agent state</span>
          <span className="mono">{count(total, "step")}</span>
        </div>
        {total > 0 ? (
          <>
            <div className="distribution-bar" aria-hidden="true">
              {distribution.map(([status, n]) => (
                <span
                  key={status}
                  className={`distribution-segment tone-${statusToneSafe(status)}`}
                  style={{ width: `${percent(n, total)}%` }}
                />
              ))}
            </div>
            <ul className="distribution-legend">
              {distribution.map(([status, n]) => (
                <li key={status}>
                  <StatusDot status={status} />
                  <span>{titleCase(status)}</span>
                  <span className="mono">{n}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </div>
  );
}

function statusToneSafe(status: string): string {
  if (status === "running") return "live";
  if (status === "succeeded" || status === "completed") return "good";
  if (status === "failed") return "bad";
  if (status === "paused" || status === "blocked" || status === "interrupted") {
    return "warn";
  }
  if (status === "cancelled" || status === "skipped") return "muted";
  return "idle";
}

export function TimelineSection({
  run,
  selectedAgentId,
  onSelectAgent,
}: {
  run: RunDetail;
  selectedAgentId: string | null;
  onSelectAgent: (id: string) => void;
}) {
  if (run.waves.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title="No workflow steps recorded"
        detail="This run has no persisted wave structure yet."
      />
    );
  }
  return (
    <div className="timeline workflow-timeline">
      {run.waves.map((wave, index) => (
        <WaveRow
          key={`${wave.waveId}-${index}`}
          wave={wave}
          index={index}
          selectedAgentId={selectedAgentId}
          onSelectAgent={onSelectAgent}
        />
      ))}
    </div>
  );
}

function waveLabel(wave: Wave, index: number): string {
  const raw = wave.phaseId ?? wave.waveId;
  if (raw === "" || (raw === wave.waveId && /^wave-\d+$/.test(raw))) {
    return `Wave ${index + 1}`;
  }
  return humanizeIdentifier(raw);
}

function agentLabel(agent: Agent): string {
  return humanizeIdentifier(agent.id);
}

function sameLabel(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function WaveRow({
  wave,
  index,
  selectedAgentId,
  onSelectAgent,
}: {
  wave: Wave;
  index: number;
  selectedAgentId: string | null;
  onSelectAgent: (id: string) => void;
}) {
  const active =
    wave.status === "running" ||
    wave.status === "failed" ||
    wave.status === "blocked" ||
    wave.status === "paused";
  const [open, setOpen] = useState(active || index === 0);
  const [showAll, setShowAll] = useState(false);
  const panelId = `wave-${index}-${wave.waveId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;

  useEffect(() => {
    if (
      wave.status === "running" ||
      wave.status === "failed" ||
      wave.status === "blocked"
    ) {
      setOpen(true);
    }
  }, [wave.status]);

  const agents = wave.agents;
  const label = waveLabel(wave, index);
  const progress = runStepProgress(agents);
  const single = agents.length === 1 ? agents[0] : null;

  if (agents.length === 0) {
    return (
      <div className="wave is-empty">
        <span className="wave-node" aria-hidden="true">
          <span className="wave-node-core tone-idle" />
        </span>
        <div className="wave-static">
          <span className="wave-title">{label}</span>
          <span className="wave-status">Not started</span>
        </div>
      </div>
    );
  }

  if (single) {
    const one = single;
    const oneLabel = agentLabel(one);
    const reason = one.reason ?? one.blocker;
    return (
      <div
        className={`wave is-single${one.id === selectedAgentId ? " is-selected" : ""}`}
      >
        <span className="wave-node" aria-hidden="true">
          <span
            className={`wave-node-core tone-${statusToneSafe(one.status)}`}
          />
        </span>
        <button
          type="button"
          className="wave-single"
          onClick={() => onSelectAgent(one.id)}
          aria-label={`Open ${oneLabel} output`}
        >
          <span className="wave-single-main">
            <span className="wave-title">
              {sameLabel(label, oneLabel) ? oneLabel : label}
            </span>
            {sameLabel(label, oneLabel) ? null : (
              <span className="wave-sub">{oneLabel}</span>
            )}
            {reason ? (
              <span className="wave-reason">{firstLine(reason, 120)}</span>
            ) : null}
          </span>
          <span className={`wave-status tone-${statusToneSafe(one.status)}`}>
            {agentStatusLabel(one.status)}
          </span>
          <span className="wave-progress mono">
            {one.turns > 0 ? count(one.turns, "turn") : ""}
          </span>
          <span className="wave-open" aria-hidden="true">
            <Icon name="chevron" size={13} />
          </span>
        </button>
      </div>
    );
  }

  const prioritized = prioritizeAgents(agents, 4);
  const visible = showAll ? prioritized.ordered : prioritized.visible;
  return (
    <div className={`wave${open ? " is-open" : ""}`}>
      <span className="wave-node" aria-hidden="true">
        <span
          className={`wave-node-core tone-${statusToneSafe(wave.status)}`}
        />
      </span>
      <button
        type="button"
        className="wave-head"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="wave-title" title={wave.phaseId ?? wave.waveId}>
          {label}
        </span>
        <span className={`wave-status tone-${statusToneSafe(wave.status)}`}>
          {wave.status === "pending"
            ? "Waiting"
            : titleCase(wave.status === "completed" ? "complete" : wave.status)}
        </span>
        <span className="wave-progress mono">
          {progress.done} of {progress.total}
        </span>
        <span className={`wave-chevron${open ? " is-open" : ""}`}>
          <Icon name="chevron" size={14} />
        </span>
      </button>
      {open ? (
        <div className="wave-body" id={panelId}>
          {visible.map((agent) => (
            <AgentRow
              key={agent.id}
              agent={agent}
              selected={agent.id === selectedAgentId}
              onSelect={onSelectAgent}
            />
          ))}
          {prioritized.hidden > 0 ? (
            <button
              type="button"
              className="wave-more"
              aria-expanded={showAll}
              onClick={() => setShowAll((value) => !value)}
            >
              {showAll ? "Show fewer" : `Show ${prioritized.hidden} more`}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function AgentRow({
  agent,
  selected,
  onSelect,
}: {
  agent: Agent;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const reason = agent.reason ?? agent.blocker;
  const meta = [
    agent.kind === "agent" ? undefined : humanizeIdentifier(agent.kind),
    agent.turns > 0 ? count(agent.turns, "turn") : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <button
      type="button"
      className={`agent-pill${selected ? " is-selected" : ""}`}
      aria-pressed={selected}
      onClick={() => onSelect(agent.id)}
      title={`Open ${agentLabel(agent)} output`}
    >
      <StatusDot status={agent.status} pulse={agent.status === "running"} />
      <span className="agent-pill-main">
        <span className="agent-pill-top">
          <span className="agent-pill-name">{agentLabel(agent)}</span>
          {meta ? <span className="agent-pill-meta">{meta}</span> : null}
          <span
            className={`agent-pill-status tone-${statusToneSafe(agent.status)}`}
          >
            {agentStatusLabel(agent.status)}
          </span>
        </span>
        {reason ? (
          <span className="agent-pill-reason">{firstLine(reason, 120)}</span>
        ) : null}
      </span>
      <span className="agent-pill-open" aria-hidden="true">
        <Icon name="chevron" size={12} />
      </span>
    </button>
  );
}

export function AgentsSection({
  run,
  selectedAgentId,
  onSelectAgent,
}: {
  run: RunDetail;
  selectedAgentId: string | null;
  onSelectAgent: (id: string) => void;
}) {
  if (run.agents.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title="No steps recorded"
        detail="The run has no persisted agent assignments."
      />
    );
  }
  return (
    <div className="agent-grid">
      {run.agents.map((agent) => (
        <button
          key={agent.id}
          type="button"
          className={`agent-card${agent.id === selectedAgentId ? " is-selected" : ""}`}
          aria-pressed={agent.id === selectedAgentId}
          onClick={() => onSelectAgent(agent.id)}
        >
          <span
            className={`agent-card-stripe tone-${statusToneSafe(agent.status)}`}
          />
          <span className="agent-card-head">
            <span className="agent-card-id mono">{agent.id}</span>
            <StatusPill status={agent.status} />
          </span>
          {agent.reason || agent.blocker || agent.kind !== "agent" ? (
            <span className="agent-card-detail">
              {agent.reason ?? agent.blocker ?? `${titleCase(agent.kind)} step`}
            </span>
          ) : null}
          <span className="agent-card-foot mono">
            <span>{agent.phaseId ?? agent.waveId}</span>
            <span>{agent.profileId ?? agent.model ?? agent.adapter}</span>
            <span>{count(agent.turns, "turn")}</span>
            {agent.attempts !== undefined && agent.attempts > 0 ? (
              <span>{count(agent.attempts, "attempt")}</span>
            ) : null}
          </span>
        </button>
      ))}
    </div>
  );
}

export function GoalsSection({
  run,
  selectedAgentId,
  onSelectAgent,
}: {
  run: RunDetail;
  selectedAgentId: string | null;
  onSelectAgent: (id: string) => void;
}) {
  const goals: Goal[] =
    run.goals.length > 0
      ? run.goals
      : run.agents.map((agent) =>
          goalFromAgent(agent, run.agents.length === 1 ? run.name : undefined),
        );
  if (goals.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title="No goals recorded"
        detail="This run has no goal projection or agent objectives."
      />
    );
  }
  return (
    <div className="goal-list">
      {goals.map((goal) => {
        const ratio =
          goal.progress ??
          (goal.maxTurns !== undefined &&
          goal.maxTurns > 0 &&
          goal.turns !== undefined
            ? Math.min(1, goal.turns / goal.maxTurns)
            : undefined);
        const ratioLabel =
          goal.progress !== undefined ? "complete" : "of turn budget";
        const agentId = goal.agentId;
        const selected = agentId === selectedAgentId;
        return (
          <div
            key={goal.id}
            className={`goal-card${selected ? " is-selected" : ""}`}
          >
            <div className="goal-head">
              <span className="goal-id mono">{goal.id}</span>
              <StatusPill status={goal.status} />
            </div>
            <p className="goal-title">{goal.title}</p>
            {goal.detail ? <p className="goal-detail">{goal.detail}</p> : null}
            <div className="goal-foot">
              <span className="mono">
                {goal.turns === undefined
                  ? "no turn data"
                  : goal.maxTurns
                    ? `${goal.turns} / ${goal.maxTurns} turns`
                    : count(goal.turns, "turn")}
              </span>
              {ratio !== undefined ? (
                <span className="goal-ratio mono">
                  {Math.round(ratio * 100)}% {ratioLabel}
                </span>
              ) : null}
            </div>
            {ratio !== undefined ? (
              <div className="goal-progress" aria-hidden="true">
                <span style={{ width: `${Math.max(2, ratio * 100)}%` }} />
              </div>
            ) : null}
            {agentId ? (
              <button
                type="button"
                className="button small goal-open"
                onClick={() => onSelectAgent(agentId)}
              >
                Inspect agent
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function artifactTone(state: string): string {
  if (state === "staged" || state === "present" || state === "complete") {
    return "good";
  }
  if (state === "missing" || state === "invalid" || state === "failed") {
    return "bad";
  }
  if (state === "declared" || state === "pending" || state === "required") {
    return "warn";
  }
  return "idle";
}

export function ArtifactStrip({
  artifacts,
  title = "Artifacts",
}: {
  artifacts: readonly Artifact[];
  title?: string;
}) {
  if (artifacts.length === 0) return null;
  const issues = artifacts.filter(
    (artifact) => artifact.state === "missing" || artifact.state === "invalid",
  ).length;
  return (
    <section
      className="artifacts"
      id="artifacts"
      aria-labelledby="artifacts-title"
    >
      <div className="section-head">
        <h2 className="section-title" id="artifacts-title">
          {title}
        </h2>
        <span className="section-meta">
          {count(artifacts.length, "artifact")}
          {issues > 0 ? ` · ${issues} issue${issues === 1 ? "" : "s"}` : ""}
        </span>
      </div>
      <ul className="artifact-list">
        {artifacts.map((artifact) => (
          <li
            key={artifact.id}
            className={`artifact-item tone-${artifactTone(artifact.state)}`}
          >
            <span className="artifact-dot" aria-hidden="true" />
            <span className="artifact-name" title={artifact.id}>
              {humanizeIdentifier(artifact.id)}
            </span>
            <span className="artifact-state">{titleCase(artifact.state)}</span>
            {artifact.required ? (
              <span className="artifact-required">required</span>
            ) : null}
            {artifact.error ? (
              <span className="artifact-error">{artifact.error}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ArtifactsSection({ run }: { run: RunDetail }) {
  if (run.artifacts.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title="No artifacts declared"
        detail="The run did not declare output artifacts."
      />
    );
  }
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">Artifact</th>
            <th scope="col">Type</th>
            <th scope="col">State</th>
            <th scope="col">Required</th>
            <th scope="col">Error</th>
          </tr>
        </thead>
        <tbody>
          {run.artifacts.map((artifact) => (
            <ArtifactRow key={artifact.id} artifact={artifact} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ArtifactRow({ artifact }: { artifact: Artifact }) {
  const tone =
    artifact.state === "staged"
      ? "good"
      : artifact.state === "missing" || artifact.state === "invalid"
        ? "bad"
        : "neutral";
  return (
    <tr>
      <td className="mono">{artifact.id}</td>
      <td>{artifact.type}</td>
      <td>
        <Tag tone={tone}>{artifact.state}</Tag>
      </td>
      <td>{artifact.required ? "required" : "optional"}</td>
      <td className="muted">{artifact.error ?? "—"}</td>
    </tr>
  );
}

export function ActivityList({
  events,
  onSelectAgent,
  emptyTitle = "No activity",
  emptyDetail,
  compact = false,
}: {
  events: ActivityEvent[];
  onSelectAgent?: (id: string) => void;
  emptyTitle?: string;
  emptyDetail?: string;
  compact?: boolean;
}) {
  if (events.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title={emptyTitle}
        detail={emptyDetail ?? "No persisted events match this filter."}
      />
    );
  }
  return (
    <ol className={`event-list${compact ? " is-compact" : ""}`}>
      {events.map((event) => {
        const agentId = event.agentId;
        return (
          <li key={event.id} className={`event level-${event.level}`}>
            <span className="event-time mono" title={absoluteTime(event.at)}>
              {event.at === undefined ? "—" : clockTime(event.at)}
            </span>
            <span className="event-body">
              <span className="event-head">
                <Tag
                  tone={
                    event.level === "error"
                      ? "bad"
                      : event.level === "warn"
                        ? "warn"
                        : "neutral"
                  }
                >
                  {event.type}
                </Tag>
                {event.code ? <Tag tone="bad">{event.code}</Tag> : null}
                {event.state && event.state !== "included" ? (
                  <Tag tone="warn">{event.state}</Tag>
                ) : null}
                {agentId ? (
                  onSelectAgent ? (
                    <button
                      type="button"
                      className="link-button mono"
                      onClick={() => onSelectAgent(agentId)}
                    >
                      {agentId}
                    </button>
                  ) : (
                    <span className="mono muted">{agentId}</span>
                  )
                ) : null}
                {event.waveId ? (
                  <span className="mono muted event-wave">{event.waveId}</span>
                ) : null}
              </span>
              {event.message ? (
                <span className="event-message">{event.message}</span>
              ) : null}
              {event.omitted && event.omitted !== event.message ? (
                <span className="event-message muted">{event.omitted}</span>
              ) : null}
              {hasMeaningfulValue(event.data) ? (
                <details className="event-data">
                  <summary>Event data</summary>
                  <Projection value={event.data} maxDepth={3} />
                </details>
              ) : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function ActivitySection({
  run,
  activity,
  selectedAgentId,
  onSelectAgent,
}: {
  run: RunDetail;
  activity: PagedView<ActivityEvent>;
  selectedAgentId: string | null;
  onSelectAgent: (id: string) => void;
}) {
  const [level, setLevel] = useState<"all" | "error">("all");
  const [agent, setAgent] = useState<string>("all");

  useEffect(() => {
    setLevel("all");
    setAgent("all");
  }, [run.id]);

  const events = activity.items.filter((event) => {
    if (level === "error" && event.level !== "error") return false;
    if (agent !== "all" && event.agentId !== agent) return false;
    return true;
  });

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
  return (
    <div className="activity">
      <div className="activity-controls">
        <div className="segmented" role="group" aria-label="Activity severity">
          <button
            type="button"
            className={level === "all" ? "is-active" : ""}
            aria-pressed={level === "all"}
            onClick={() => setLevel("all")}
          >
            All
          </button>
          <button
            type="button"
            className={level === "error" ? "is-active" : ""}
            aria-pressed={level === "error"}
            onClick={() => setLevel("error")}
          >
            Errors
          </button>
        </div>
        <label className="select-label">
          <span className="sr-only">Filter activity by agent</span>
          <select
            value={agent}
            onChange={(event) => setAgent(event.target.value)}
            className="select"
          >
            <option value="all">All agents</option>
            {run.agents.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.id}
              </option>
            ))}
          </select>
        </label>
        <span className="activity-count mono">
          {count(events.length, "event")}
        </span>
      </div>
      <ActivityList
        events={events}
        onSelectAgent={onSelectAgent}
        emptyTitle="No matching activity"
        emptyDetail="No persisted events match the current filters."
      />
      {activity.hasMore ? (
        <button
          type="button"
          className="button load-more"
          onClick={activity.loadMore}
          disabled={activity.loadingMore}
        >
          {activity.loadingMore ? "Loading" : "Load more events"}
        </button>
      ) : null}
      {activity.error && activity.items.length > 0 ? (
        <p className="inline-error" role="alert">
          {activity.error}
        </p>
      ) : null}
    </div>
  );
}

export function BoardTaskRow({
  task,
  selected,
  onSelect,
}: {
  task: BoardTask;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      className={`board-task${selected ? " is-selected" : ""}`}
      aria-pressed={selected}
      onClick={() => onSelect(task.id)}
    >
      <span className="board-task-priority mono">{task.priority ?? "—"}</span>
      <span className="board-task-body">
        <span className="board-task-title">{task.title}</span>
        <span className="board-task-meta mono">
          {task.id}
          <span className="sep">·</span>
          {task.status}
          {task.type ? (
            <>
              <span className="sep">·</span>
              {task.type}
            </>
          ) : null}
        </span>
      </span>
      <Icon name="chevron" size={13} />
    </button>
  );
}

export function TasksSection({
  linked,
  board,
  selectedTaskId,
  onSelectTask,
}: {
  linked: ResourceView<RunTasks>;
  board: ResourceView<BoardData>;
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
}) {
  const linkedTasks =
    linked.data?.state === "available" ? linked.data.tasks : [];
  const readyTasks = board.data?.state === "available" ? board.data.tasks : [];
  const tasks = linkedTasks.length > 0 ? linkedTasks : readyTasks;
  const source =
    linkedTasks.length > 0
      ? linked.data?.agent
        ? `linked to ${linked.data.agent}`
        : "linked to this run"
      : "ready board";

  if (
    tasks.length === 0 &&
    linked.loading &&
    (linked.data === null || board.loading) &&
    board.data === null
  ) {
    return <Skeleton lines={4} />;
  }
  if (
    tasks.length === 0 &&
    board.error &&
    board.data === null &&
    linked.error === null
  ) {
    return (
      <StateBlock
        kind="error"
        title="Board unavailable"
        detail={board.error}
        actionLabel="Retry"
        onAction={board.retry}
      />
    );
  }
  if (tasks.length === 0 && linked.error && board.data === null) {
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
  if (tasks.length === 0 && linked.data?.state === "unavailable") {
    return (
      <StateBlock
        kind="empty"
        title="Linked tasks unavailable"
        detail={
          linked.data.reason ??
          "The run has no linked board projection for this workspace."
        }
      />
    );
  }
  if (tasks.length === 0) {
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
        {count(tasks.length, "task")} · {source}
      </p>
      {linked.error && linkedTasks.length === 0 ? (
        <p className="inline-error" role="alert">
          Linked tasks unavailable: {linked.error}
        </p>
      ) : null}
      {tasks.map((task) => (
        <BoardTaskRow
          key={task.id}
          task={task}
          selected={task.id === selectedTaskId}
          onSelect={onSelectTask}
        />
      ))}
      {linkedTasks.length === 0 && board.data?.state === "unavailable" ? (
        <p className="inline-error">
          Ready board: {board.data.reason ?? "unavailable"}
        </p>
      ) : null}
    </div>
  );
}

export function DiagnosticsSection({
  run,
  bootstrap,
  online,
  lastUpdated,
  now,
  modules,
}: {
  run: RunDetail;
  bootstrap: Bootstrap | null;
  online: boolean;
  lastUpdated: number | null;
  now: number;
  modules: ModuleInfo[];
}) {
  const issues = run.artifacts.filter(
    (artifact) => artifact.state === "missing" || artifact.state === "invalid",
  );
  const extras: Array<[string, unknown]> = [];
  if (hasMeaningfulValue(run.config.settings)) {
    extras.push(["settings", run.config.settings]);
  }
  for (const key of ["header", "summary"]) {
    if (hasMeaningfulValue(run.raw[key])) extras.push([key, run.raw[key]]);
  }
  return (
    <div className="diagnostics">
      {run.error ? (
        <div className="alert alert-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{run.error}</span>
        </div>
      ) : null}
      <dl className="kv-grid">
        <KeyValue label="Run id" mono>
          {run.id}
        </KeyValue>
        <KeyValue label="Strategy" mono>
          {run.strategy}
        </KeyValue>
        <KeyValue label="Adapter" mono>
          {run.config.adapter || run.adapter}
        </KeyValue>
        <KeyValue label="Profile" mono>
          {run.config.profileId ?? "—"}
        </KeyValue>
        <KeyValue label="Model" mono>
          {run.config.model ?? "—"}
        </KeyValue>
        <KeyValue label="Sealed" mono>
          {run.sealed ? "yes" : "no"}
        </KeyValue>
        <KeyValue label="Stopped" mono>
          {run.stopped ? "yes" : "no"}
        </KeyValue>
        <KeyValue label="Revision" mono>
          {run.revision ?? "—"}
        </KeyValue>
        <KeyValue label="Plan digest" mono>
          {run.config.planDigest ? shortId(run.config.planDigest, 18) : "—"}
        </KeyValue>
        <KeyValue label="Project dir" mono>
          {run.project?.dir ?? "—"}
        </KeyValue>
        <KeyValue label="Created" title={absoluteTime(run.createdAt)}>
          {relativeTime(run.createdAt, now)}
        </KeyValue>
        <KeyValue label="Updated" title={absoluteTime(run.updatedAt)}>
          {relativeTime(run.updatedAt, now)}
        </KeyValue>
        <KeyValue label="API" mono>
          {online ? "online" : "offline"}
          {lastUpdated ? ` · ${relativeTime(lastUpdated, now)}` : ""}
        </KeyValue>
      </dl>
      {run.lifecycleReason && run.lifecycleReason !== run.error ? (
        <div className="diag-block">
          <h3 className="diag-title">Lifecycle</h3>
          <p className="small muted">{run.lifecycleReason}</p>
        </div>
      ) : null}
      {issues.length > 0 ? (
        <div className="diag-block">
          <h3 className="diag-title">Artifact problems</h3>
          <ul className="issue-list">
            {issues.map((artifact) => (
              <li key={artifact.id}>
                <Tag tone="bad">{artifact.state}</Tag>
                <span className="mono">{artifact.id}</span>
                <span className="muted">{artifact.error ?? artifact.type}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {modules.length > 0 ? (
        <div className="diag-block">
          <h3 className="diag-title">Modules</h3>
          <ul className="module-list">
            {modules.map((module) => (
              <li key={module.id}>
                <span className="mono">{module.id}</span>
                <span className="muted">{module.title}</span>
                <Tag tone="neutral">{module.section?.kind ?? "module"}</Tag>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {bootstrap ? (
        <div className="diag-block">
          <h3 className="diag-title">Presentation</h3>
          <p className="small muted">
            layout{" "}
            <span className="mono">
              {bootstrap.presentations[run.strategy]?.layout ??
                run.presentation?.layout ??
                "generic"}
            </span>
            {" · "}
            {run.presentation?.sections === undefined
              ? "derived sections"
              : `${run.presentation.sections.length} sections`}
            {bootstrap.demo.enabled ? " · demo fixture" : ""}
          </p>
        </div>
      ) : null}
      {extras.map(([key, value]) => (
        <details className="diag-extra" key={key}>
          <summary>{titleCase(key)}</summary>
          <Projection value={value} maxDepth={5} />
        </details>
      ))}
    </div>
  );
}

const parseModule = (value: unknown) => normalizeModulePayload(value);

export function ModuleSection({
  section,
  module,
  refreshKey,
}: {
  section: PresentationSection;
  module: ModuleInfo | undefined;
  refreshKey: number;
}) {
  const moduleId = section.module ?? module?.id;
  const resource = useResource(
    moduleId ? `/api/modules/${encodeURIComponent(moduleId)}` : null,
    parseModule,
    refreshKey,
  );

  if (!moduleId) {
    return (
      <StateBlock
        kind="empty"
        title="Module section has no target"
        detail="The presentation section does not name a module id."
      />
    );
  }
  if (resource.loading && resource.data === null) return <Skeleton lines={4} />;
  if (resource.error) {
    return (
      <StateBlock
        kind="error"
        title={`${module?.title ?? moduleId} could not be loaded`}
        detail={resource.error}
        actionLabel="Retry"
        onAction={resource.retry}
      />
    );
  }
  const payload = resource.data;
  if (payload?.state === "unavailable") {
    return (
      <StateBlock
        kind="empty"
        title={`${module?.title ?? moduleId} is unavailable`}
        detail={payload.reason ?? "The module reported that it is unavailable."}
      />
    );
  }
  if (payload?.data === undefined) {
    return (
      <StateBlock
        kind="empty"
        title={`${module?.title ?? moduleId} returned no data`}
        detail={payload?.reason}
      />
    );
  }
  return <Projection value={payload.data} maxDepth={5} />;
}
