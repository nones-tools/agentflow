import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  fallbackPresentation,
  matchesFilter,
  mergeActivity,
  mergeHistory,
  normalizeActivityPage,
  normalizeBoard,
  normalizeBoardTaskDetail,
  normalizeBootstrap,
  normalizeHistoryPage,
  normalizeQuery,
  normalizeRunDetail,
  normalizeRunTasks,
  normalizeRuns,
  presentationFor,
  RUN_FILTERS,
  type ActivityEvent,
  type Bootstrap,
  type HistoryMessage,
  type RunDetail,
  type RunFilter,
  type RunSummary,
} from "./model";
import { absoluteTime, count, percent, relativeTime, shortId } from "./format";
import { useNow, useOnline, usePaged, usePolling, useResource } from "./hooks";
import { Inspector } from "./inspector";
import {
  ActivitySection,
  AgentsSection,
  ArtifactsSection,
  DiagnosticsSection,
  GoalsSection,
  ModuleSection,
  OverviewSection,
  TasksSection,
  TimelineSection,
  type PagedView,
} from "./sections";
import {
  BrandMark,
  CopyButton,
  Icon,
  Skeleton,
  StateBlock,
  StatusDot,
  StatusPill,
  Tag,
  type IconName,
} from "./ui";

type View = "all" | "workflow" | "agents" | "goals";

type Pane = "runs" | "run" | "inspector";

const COMPACT_QUERY = "(max-width: 1180px)";

const PANES: Array<{ id: Pane; label: string; icon: IconName }> = [
  { id: "runs", label: "Runs", icon: "pulse" },
  { id: "run", label: "Run", icon: "workflow" },
  { id: "inspector", label: "Inspector", icon: "agents" },
];

function useCompactLayout(): boolean {
  const [compact, setCompact] = useState(
    () => window.matchMedia(COMPACT_QUERY).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(COMPACT_QUERY);
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return compact;
}

function paneFromQuery(query: {
  agent?: string;
  task?: string;
  tab?: string;
  run?: string;
}): Pane {
  if (
    query.agent ||
    query.task ||
    (query.tab !== undefined && query.tab !== "conversation")
  ) {
    return "inspector";
  }
  return query.run ? "run" : "runs";
}

function paneFromLocation(
  search: string,
  query: {
    agent?: string;
    task?: string;
    tab?: string;
    run?: string;
  },
): Pane {
  const requested = new URLSearchParams(search).get("pane");
  if (
    requested === "runs" ||
    requested === "run" ||
    requested === "inspector"
  ) {
    return requested;
  }
  return paneFromQuery(query);
}

const VIEWS: Array<{ id: View; label: string; short: string; icon: IconName }> =
  [
    { id: "all", label: "All runs", short: "All", icon: "pulse" },
    {
      id: "workflow",
      label: "Workflows",
      short: "Workflows",
      icon: "workflow",
    },
    { id: "agents", label: "Agents", short: "Agents", icon: "agents" },
    { id: "goals", label: "Goals", short: "Goals", icon: "goals" },
  ];

const REFRESH_MS = 8000;

export function App() {
  const initial = useMemo(() => normalizeQuery(window.location.search), []);
  const [view, setView] = useState<View>(initial.view ?? "all");
  const [filter, setFilter] = useState<RunFilter>(
    (initial.filter as RunFilter | undefined) ?? "all",
  );
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState(initial.tab ?? "conversation");
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    initial.run ?? null,
  );
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    initial.agent ?? null,
  );
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    initial.task ?? null,
  );
  const [pane, setPane] = useState<Pane>(() =>
    paneFromLocation(window.location.search, initial),
  );
  const [refreshKey, setRefreshKey] = useState(0);
  const [focusTick, setFocusTick] = useState(0);
  const now = useNow(30_000);
  const online = useOnline();
  const compact = useCompactLayout();
  const compactRef = useRef(compact);
  compactRef.current = compact;
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const mainRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const compactNavRef = useRef<HTMLElement>(null);
  const inspectorHeadRef = useRef<HTMLDivElement>(null);
  const heroHeadingRef = useRef<HTMLHeadingElement>(null);
  const handledFocusRef = useRef(0);

  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);
  usePolling(refresh, REFRESH_MS);

  const bootstrap = useResource(
    "/api/bootstrap",
    normalizeBootstrap,
    refreshKey,
  );
  const runs = useResource("/api/runs", normalizeRuns, refreshKey);
  const detail = useResource(
    selectedRunId
      ? `/api/runs/${encodeURIComponent(selectedRunId)}?limit=500`
      : null,
    normalizeRunDetail,
    refreshKey,
  );
  const runDetail = detail.data;
  const activity = usePaged<ActivityEvent>(
    selectedRunId
      ? `/api/runs/${encodeURIComponent(selectedRunId)}/activity`
      : null,
    normalizeActivityPage,
    mergeActivity,
    refreshKey,
  );
  const history = usePaged<HistoryMessage, import("./model").HistoryMeta>(
    selectedRunId && selectedAgentId
      ? `/api/runs/${encodeURIComponent(selectedRunId)}/agents/${encodeURIComponent(selectedAgentId)}/history`
      : null,
    normalizeHistoryPage,
    mergeHistory,
    refreshKey,
  );
  const board = useResource("/api/board", normalizeBoard, refreshKey);
  const runTasks = useResource(
    selectedRunId
      ? `/api/runs/${encodeURIComponent(selectedRunId)}/tasks?limit=200`
      : null,
    normalizeRunTasks,
    refreshKey,
  );
  const agentTasks = useResource(
    selectedRunId && selectedAgentId
      ? `/api/runs/${encodeURIComponent(selectedRunId)}/tasks?limit=200&agent=${encodeURIComponent(selectedAgentId)}`
      : null,
    normalizeRunTasks,
    refreshKey,
  );
  const boardTask = useResource(
    selectedTaskId ? `/api/board/${encodeURIComponent(selectedTaskId)}` : null,
    normalizeBoardTaskDetail,
    refreshKey,
  );

  const layoutFor = useCallback(
    (strategy: string) => bootstrap.data?.presentations[strategy]?.layout,
    [bootstrap.data],
  );

  const viewCounts = useMemo(() => {
    const all = runs.data ?? [];
    const result: Record<View, number> = {
      all: all.length,
      workflow: 0,
      agents: 0,
      goals: 0,
    };
    for (const run of all) {
      const layout = layoutFor(run.strategy);
      if (layout) result[layout] += 1;
    }
    return result;
  }, [runs.data, layoutFor]);

  const filteredRuns = useMemo(() => {
    const all = runs.data ?? [];
    const query = search.trim().toLowerCase();
    return all.filter((run) => {
      if (view !== "all") {
        if (!bootstrap.data) {
          // Bootstrap failure should not hide work; the generic view stays usable.
        } else if (layoutFor(run.strategy) !== view) {
          return false;
        }
      }
      if (!matchesFilter(run.status, filter)) return false;
      if (query === "") return true;
      return [run.name ?? "", run.id, run.strategy, run.adapter]
        .join(" ")
        .toLowerCase()
        .includes(query);
    });
  }, [runs.data, view, filter, search, bootstrap.data, layoutFor]);

  const activeSummary = useMemo(
    () => runs.data?.find((run) => run.id === selectedRunId) ?? null,
    [runs.data, selectedRunId],
  );
  const presentation = useMemo(
    () => presentationFor(detail.data, activeSummary, bootstrap.data),
    [detail.data, activeSummary, bootstrap.data],
  );
  const sections =
    presentation.sections === undefined
      ? (fallbackPresentation().sections ?? [])
      : presentation.sections;

  useEffect(() => {
    if (!runs.data) return;
    if (selectedRunId === null) {
      if (filteredRuns.length > 0) {
        setSelectedRunId(filteredRuns[0].id);
        setSelectedAgentId(null);
        setSelectedTaskId(null);
        setTab("conversation");
      }
      return;
    }
    // Keep deep links to runs outside the bounded list; only move selection
    // when the list proves the current run is filtered out.
    const known = runs.data.some((run) => run.id === selectedRunId);
    const visible = filteredRuns.some((run) => run.id === selectedRunId);
    if (known && !visible) {
      setSelectedRunId(filteredRuns[0]?.id ?? null);
      setSelectedAgentId(null);
      setSelectedTaskId(null);
      setTab("conversation");
    }
  }, [runs.data, filteredRuns, selectedRunId]);

  useEffect(() => {
    if (!detail.data) return;
    const agents = detail.data.agents;
    if (agents.length === 0) {
      if (selectedAgentId !== null) setSelectedAgentId(null);
      return;
    }
    if (
      selectedAgentId === null ||
      !agents.some((agent) => agent.id === selectedAgentId)
    ) {
      setSelectedAgentId(
        agents.find((agent) => agent.status === "running")?.id ?? agents[0].id,
      );
    }
  }, [detail.data, selectedAgentId]);

  useEffect(() => {
    const params = new URLSearchParams();
    if (selectedRunId) params.set("run", selectedRunId);
    if (selectedAgentId) params.set("agent", selectedAgentId);
    if (view !== "all") params.set("view", view);
    if (filter !== "all") params.set("filter", filter);
    if (tab !== "conversation") params.set("tab", tab);
    if (selectedTaskId) params.set("task", selectedTaskId);
    params.set("pane", pane);
    const next = `${window.location.pathname}${params.toString() ? `?${params}` : ""}`;
    if (`${window.location.pathname}${window.location.search}` !== next) {
      window.history.replaceState(null, "", next);
    }
  }, [selectedRunId, selectedAgentId, view, filter, tab, selectedTaskId, pane]);

  useEffect(() => {
    const onPopState = () => {
      const query = normalizeQuery(window.location.search);
      setView(query.view ?? "all");
      setFilter((query.filter as RunFilter | undefined) ?? "all");
      setTab(query.tab ?? "conversation");
      setSelectedRunId(query.run ?? null);
      setSelectedAgentId(query.agent ?? null);
      setSelectedTaskId(query.task ?? null);
      setPane(paneFromLocation(window.location.search, query));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (focusTick === 0 || focusTick === handledFocusRef.current) return;
    handledFocusRef.current = focusTick;
    if (!compact) return;
    const target =
      pane === "inspector"
        ? inspectorHeadRef.current
        : pane === "run"
          ? (heroHeadingRef.current ?? mainRef.current)
          : railRef.current;
    if (pane === "run") {
      mainRef.current?.scrollTo({ top: 0, behavior: "auto" });
    }
    target?.focus({ preventScroll: true });
  }, [focusTick, pane, compact]);

  useEffect(() => {
    if (compact) return;
    if (
      compactNavRef.current &&
      compactNavRef.current.contains(document.activeElement)
    ) {
      mainRef.current?.focus({ preventScroll: true });
    }
  }, [compact]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      if (target instanceof HTMLElement) {
        if (
          target.isContentEditable ||
          /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(target.tagName)
        ) {
          return;
        }
      }
      if (event.key === "r" || event.key === "R") {
        event.preventDefault();
        refresh();
      } else if (event.key === "Escape" && selectedTaskId) {
        setSelectedTaskId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [refresh, selectedTaskId]);

  useEffect(() => {
    const name = detail.data?.name ?? activeSummary?.name;
    const title = name
      ? `${name} · ${presentation.title ?? "AgentFlow"}`
      : "AgentFlow console";
    document.title = bootstrap.data?.demo.enabled ? `[Demo] ${title}` : title;
  }, [
    detail.data?.name,
    activeSummary?.name,
    presentation.title,
    bootstrap.data?.demo.enabled,
  ]);

  const activeAgent =
    detail.data?.agents.find((agent) => agent.id === selectedAgentId) ?? null;

  const lastUpdated = useMemo(() => {
    const times = [
      runs.at,
      detail.at,
      activity.at,
      history.at,
      board.at,
      runTasks.at,
      agentTasks.at,
      bootstrap.at,
    ].filter((value): value is number => value !== null);
    return times.length > 0 ? Math.max(...times) : null;
  }, [
    runs.at,
    detail.at,
    activity.at,
    history.at,
    board.at,
    runTasks.at,
    agentTasks.at,
    bootstrap.at,
  ]);

  const refreshing =
    runs.refreshing ||
    detail.refreshing ||
    board.refreshing ||
    activity.refreshing ||
    runTasks.refreshing;

  const apiError = runs.error ?? bootstrap.error;
  const connectionStatus =
    !online || apiError ? "failed" : detail.loading ? "pending" : "running";

  const focusPane = useCallback((target: Pane) => {
    setPane(target);
    if (compactRef.current) setFocusTick((value) => value + 1);
  }, []);

  const selectRun = useCallback(
    (id: string) => {
      setSelectedRunId(id);
      setSelectedAgentId(null);
      setSelectedTaskId(null);
      setTab("conversation");
      mainRef.current?.scrollTo({ top: 0, behavior: "auto" });
      focusPane("run");
    },
    [focusPane],
  );

  const selectAgent = useCallback((id: string) => {
    const entering = paneRef.current !== "inspector";
    setSelectedAgentId(id);
    setTab("conversation");
    setPane("inspector");
    if (compactRef.current && entering) {
      setFocusTick((value) => value + 1);
    }
  }, []);

  const selectTask = useCallback((id: string) => {
    const entering = paneRef.current !== "inspector";
    setSelectedTaskId(id);
    setTab("tasks");
    setPane("inspector");
    if (compactRef.current && entering) {
      setFocusTick((value) => value + 1);
    }
  }, []);

  const openInspectorTab = useCallback((nextTab: string) => {
    const entering = paneRef.current !== "inspector";
    setTab(nextTab);
    setPane("inspector");
    if (compactRef.current && entering) {
      setFocusTick((value) => value + 1);
    }
  }, []);

  const clearFilters = useCallback(() => {
    setView("all");
    setFilter("all");
    setSearch("");
  }, []);

  const projectLabel =
    bootstrap.data?.project.name ??
    bootstrap.data?.project.dir ??
    activeSummary?.project?.name ??
    activeSummary?.project?.dir;

  return (
    <div className="app" data-pane={pane}>
      <a
        className="skip-link"
        href="#main"
        onClick={(event) => {
          if (!compactRef.current || paneRef.current === "run") return;
          event.preventDefault();
          focusPane("run");
        }}
      >
        Skip to run content
      </a>
      <CompactNav
        pane={pane}
        onSelect={setPane}
        runs={filteredRuns.length}
        demo={bootstrap.data?.demo.enabled ?? false}
        navRef={compactNavRef}
      />
      <RunRail
        containerRef={railRef}
        view={view}
        onView={setView}
        viewCounts={viewCounts}
        filter={filter}
        onFilter={setFilter}
        search={search}
        onSearch={setSearch}
        runs={filteredRuns}
        selectedRunId={selectedRunId}
        onSelectRun={selectRun}
        project={projectLabel}
        demo={bootstrap.data?.demo.enabled ?? false}
        demoLabel={bootstrap.data?.demo.label}
        online={online}
        apiError={apiError}
        lastUpdated={lastUpdated}
        refreshing={refreshing}
        now={now}
        onRefresh={refresh}
        onClearFilters={clearFilters}
        filtered={view !== "all" || filter !== "all" || search.trim() !== ""}
      />

      <main className="main" id="main" ref={mainRef} tabIndex={-1}>
        <div className="main-topbar">
          <div className="crumbs">
            <span>Runs</span>
            <Icon name="chevron" size={11} />
            <span className="mono">
              {selectedRunId ? shortId(selectedRunId, 16) : "none"}
            </span>
            <span className="crumb-view">
              {VIEWS.find((item) => item.id === view)?.short}
            </span>
          </div>
          <div className="topbar-actions">
            <span className="connection">
              <StatusDot
                status={connectionStatus}
                pulse={connectionStatus === "running"}
              />
              {!online ? "Offline" : apiError ? "API error" : "Polling 8s"}
            </span>
            <span className="mono muted last-update">
              {lastUpdated ? relativeTime(lastUpdated, now) : "—"}
            </span>
            <button
              type="button"
              className={`button icon-button${refreshing ? " is-spinning" : ""}`}
              onClick={refresh}
              aria-label="Refresh run data"
              title="Refresh (R)"
            >
              <Icon name="refresh" size={15} />
            </button>
          </div>
        </div>

        <div className="main-content">
          {!online || runs.error ? (
            <div className="alert alert-warn banner" role="alert">
              <Icon name="alert" size={15} />
              <span>
                {!online
                  ? "This browser is offline. Showing the last loaded state."
                  : runs.data
                    ? `Refresh failed: ${runs.error}. Showing the last loaded state.`
                    : `Cannot reach the AgentFlow daemon: ${runs.error}`}
              </span>
              <button type="button" className="button small" onClick={refresh}>
                Retry
              </button>
            </div>
          ) : null}

          {bootstrap.error && runs.data ? (
            <div className="alert alert-warn banner" role="status">
              <Icon name="alert" size={15} />
              <span>
                Presentation metadata unavailable; using fallback sections.
              </span>
            </div>
          ) : null}

          {runs.loading && !runs.data ? (
            <div className="main-loading">
              <Skeleton lines={3} className="hero-skeleton" />
              <Skeleton lines={9} />
            </div>
          ) : selectedRunId === null ? (
            <div className="main-empty">
              {runs.error && !runs.data ? (
                <StateBlock
                  kind="error"
                  title="Runs could not be loaded"
                  detail={runs.error}
                  actionLabel="Retry"
                  onAction={runs.retry}
                />
              ) : runs.data && runs.data.length === 0 ? (
                <StateBlock
                  kind="empty"
                  title="No runs recorded"
                  detail="Start a run with agentflow run, then refresh this console."
                  actionLabel="Refresh"
                  onAction={refresh}
                />
              ) : (
                <StateBlock
                  kind="empty"
                  title="No runs in this view"
                  detail={
                    filteredRuns.length === 0
                      ? "No persisted runs match the current view, status filter and search."
                      : "Select a run from the navigator."
                  }
                  actionLabel="Show all runs"
                  onAction={clearFilters}
                />
              )}
            </div>
          ) : (
            <>
              <RunHero
                summary={activeSummary}
                run={detail.data}
                demo={bootstrap.data?.demo.enabled ?? false}
                now={now}
                refreshing={refreshing}
                onRefresh={refresh}
                headingRef={heroHeadingRef}
              />
              {detail.data?.error ? (
                <div className="alert alert-error banner" role="alert">
                  <Icon name="alert" size={15} />
                  <span>{detail.data.error}</span>
                </div>
              ) : null}
              {detail.error && !detail.data ? (
                <div className="section">
                  <StateBlock
                    kind="error"
                    title="Run snapshot unavailable"
                    detail={detail.error}
                    actionLabel="Retry"
                    onAction={detail.retry}
                  />
                </div>
              ) : null}
              {detail.loading && !detail.data ? (
                <div className="section">
                  <Skeleton lines={8} />
                </div>
              ) : null}
              {runDetail ? (
                sections.length === 0 ? (
                  <div className="section">
                    <StateBlock
                      kind="empty"
                      title="No sections configured"
                      detail="This run's presentation declares an empty section list."
                    />
                  </div>
                ) : (
                  <div className="sections">
                    {sections.map((section) => (
                      <RunSection
                        key={section.id}
                        section={section}
                        run={runDetail}
                        bootstrap={bootstrap.data}
                        activity={activity}
                        board={board}
                        linked={runTasks}
                        selectedAgentId={selectedAgentId}
                        selectedTaskId={selectedTaskId}
                        onSelectAgent={selectAgent}
                        onSelectTask={selectTask}
                        onOpenTasks={() => openInspectorTab("tasks")}
                        online={online}
                        lastUpdated={lastUpdated}
                        now={now}
                        refreshKey={refreshKey}
                      />
                    ))}
                  </div>
                )
              ) : null}
            </>
          )}
        </div>
      </main>

      <div className="inspector-slot" id="pane-inspector" tabIndex={-1}>
        <Inspector
          run={detail.data}
          agents={detail.data?.agents ?? []}
          selectedAgent={activeAgent}
          selectedAgentId={selectedAgentId}
          onSelectAgent={selectAgent}
          tab={tab}
          onTabChange={openInspectorTab}
          headRef={inspectorHeadRef}
          activity={activity}
          history={history}
          board={board}
          runTasks={runTasks}
          agentTasks={agentTasks}
          boardTask={boardTask}
          selectedTaskId={selectedTaskId}
          onSelectTask={selectTask}
          onClearTask={() => setSelectedTaskId(null)}
          bootstrap={bootstrap.data}
          online={online}
          lastUpdated={lastUpdated}
          now={now}
        />
      </div>
    </div>
  );
}

function CompactNav({
  pane,
  onSelect,
  runs,
  demo,
  navRef,
}: {
  pane: Pane;
  onSelect: (pane: Pane) => void;
  runs: number;
  demo: boolean;
  navRef: RefObject<HTMLElement | null>;
}) {
  const refs = useRef(new Map<Pane, HTMLButtonElement>());
  const move = (direction: 1 | -1) => {
    const index = Math.max(
      0,
      PANES.findIndex((item) => item.id === pane),
    );
    const next = PANES[(index + direction + PANES.length) % PANES.length];
    if (!next) return;
    onSelect(next.id);
    refs.current.get(next.id)?.focus();
  };
  const activate = (index: number) => {
    const next = PANES[index];
    if (!next) return;
    onSelect(next.id);
    refs.current.get(next.id)?.focus();
  };
  return (
    <nav className="compact-nav" aria-label="Console panes" ref={navRef}>
      <div className="compact-brand">
        <BrandMark />
        <span className="compact-brand-name">agentflow</span>
        {demo ? <span className="demo-chip">demo</span> : null}
      </div>
      <div className="compact-panes">
        {PANES.map((item, index) => (
          <button
            key={item.id}
            ref={(element) => {
              if (element) refs.current.set(item.id, element);
              else refs.current.delete(item.id);
            }}
            type="button"
            className={`compact-pane${pane === item.id ? " is-active" : ""}`}
            aria-current={pane === item.id ? "page" : undefined}
            aria-controls={
              item.id === "runs"
                ? "pane-runs"
                : item.id === "run"
                  ? "main"
                  : "pane-inspector"
            }
            onClick={() => onSelect(item.id)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                event.preventDefault();
                move(1);
              } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                event.preventDefault();
                move(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                activate(0);
              } else if (event.key === "End") {
                event.preventDefault();
                activate(PANES.length - 1);
              }
            }}
          >
            <Icon name={item.icon} size={15} />
            <span className="compact-pane-label">{item.label}</span>
            {item.id === "runs" && runs > 0 ? (
              <span className="compact-pane-count mono">{runs}</span>
            ) : null}
          </button>
        ))}
      </div>
    </nav>
  );
}

function RunRail({
  containerRef,
  view,
  onView,
  viewCounts,
  filter,
  onFilter,
  search,
  onSearch,
  runs,
  selectedRunId,
  onSelectRun,
  project,
  demo,
  demoLabel,
  online,
  apiError,
  lastUpdated,
  refreshing,
  now,
  onRefresh,
  onClearFilters,
  filtered,
}: {
  containerRef: RefObject<HTMLElement | null>;
  view: View;
  onView: (view: View) => void;
  viewCounts: Record<View, number>;
  filter: RunFilter;
  onFilter: (filter: RunFilter) => void;
  search: string;
  onSearch: (value: string) => void;
  runs: RunSummary[];
  selectedRunId: string | null;
  onSelectRun: (id: string) => void;
  project?: string;
  demo: boolean;
  demoLabel?: string;
  online: boolean;
  apiError: string | null;
  lastUpdated: number | null;
  refreshing: boolean;
  now: number;
  onRefresh: () => void;
  onClearFilters: () => void;
  filtered: boolean;
}) {
  return (
    <aside
      className="rail"
      id="pane-runs"
      ref={containerRef}
      tabIndex={-1}
      aria-label="Run navigator"
    >
      <div className="brand">
        <BrandMark />
        <div className="brand-copy">
          <span className="brand-name">agentflow</span>
          <span className="brand-sub">operations console</span>
        </div>
        {demo ? (
          <span className="demo-chip" title={demoLabel ?? "Demo fixture data"}>
            demo
          </span>
        ) : null}
      </div>
      {project ? (
        <p className="project-line mono" title={project}>
          {project}
        </p>
      ) : null}

      <nav className="views" aria-label="Run views">
        {VIEWS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`view-button${view === item.id ? " is-active" : ""}`}
            aria-current={view === item.id ? "page" : undefined}
            onClick={() => onView(item.id)}
          >
            <Icon name={item.icon} size={16} />
            <span>{item.label}</span>
            {viewCounts[item.id] > 0 ? (
              <span className="view-count mono">{viewCounts[item.id]}</span>
            ) : null}
          </button>
        ))}
      </nav>

      <div className="rail-runs">
        <div className="rail-section-head">
          <span>Runs</span>
          <span className="mono">{runs.length}</span>
        </div>
        <div
          className="filters"
          role="group"
          aria-label="Filter runs by status"
        >
          {RUN_FILTERS.map((statusFilter) => (
            <button
              key={statusFilter}
              type="button"
              className={`filter-chip${filter === statusFilter ? " is-active" : ""}`}
              aria-pressed={filter === statusFilter}
              onClick={() => onFilter(statusFilter)}
            >
              {statusFilter === "historic"
                ? "Historic"
                : statusFilter === "completed"
                  ? "Completed"
                  : statusFilter === "all"
                    ? "All"
                    : statusFilter === "active"
                      ? "Active"
                      : "Failed"}
            </button>
          ))}
        </div>
        <label className="search">
          <Icon name="search" size={14} />
          <span className="sr-only">Search runs</span>
          <input
            type="search"
            value={search}
            placeholder="Name, id, strategy"
            onChange={(event) => onSearch(event.target.value)}
          />
          {search ? (
            <button
              type="button"
              className="search-clear"
              aria-label="Clear search"
              onClick={() => onSearch("")}
            >
              <Icon name="close" size={12} />
            </button>
          ) : null}
        </label>

        <ul className="run-list">
          {runs.map((run) => (
            <li key={run.id}>
              <button
                type="button"
                className={`run-item${run.id === selectedRunId ? " is-selected" : ""}`}
                aria-current={run.id === selectedRunId ? "true" : undefined}
                onClick={() => onSelectRun(run.id)}
                title={`${run.name ?? run.id}\n${run.id}`}
              >
                <StatusDot
                  status={run.status}
                  pulse={run.status === "running"}
                />
                <span className="run-item-main">
                  <span className="run-item-top">
                    <span className="run-name">{run.name ?? run.id}</span>
                    <span className="run-time mono">
                      {relativeTime(run.updatedAt, now)}
                    </span>
                  </span>
                  <span className="run-meta mono">
                    {run.strategy}
                    <span className="sep">·</span>
                    {run.adapter}
                    <span className="sep">·</span>
                    {shortId(run.id, 9)}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>

        {runs.length === 0 ? (
          <div className="rail-empty">
            <p>
              {viewCounts.all === 0
                ? "No runs recorded."
                : "No runs match this view."}
            </p>
            {filtered ? (
              <button
                type="button"
                className="button small"
                onClick={onClearFilters}
              >
                Clear filters
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="rail-footer">
        <div className="rail-connection">
          <StatusDot status={!online || apiError ? "failed" : "running"} />
          <span>
            {!online ? "Offline" : apiError ? "API error" : "Live polling"}
          </span>
          <span className="mono">
            {lastUpdated ? relativeTime(lastUpdated, now) : "—"}
          </span>
        </div>
        <button
          type="button"
          className={`button icon-button${refreshing ? " is-spinning" : ""}`}
          onClick={onRefresh}
          title="Refresh (R)"
          aria-label="Refresh all data"
        >
          <Icon name="refresh" size={14} />
        </button>
        <kbd title="Press R to refresh">R</kbd>
      </div>
    </aside>
  );
}

function RunHero({
  summary,
  run,
  demo,
  now,
  refreshing,
  onRefresh,
  headingRef,
}: {
  summary: RunSummary | null;
  run: RunDetail | null;
  demo: boolean;
  now: number;
  refreshing: boolean;
  onRefresh: () => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  if (!summary && !run) {
    return <Skeleton lines={4} className="hero-skeleton" />;
  }
  const id = run?.id ?? summary?.id ?? "";
  const name = run?.name ?? summary?.name ?? id;
  const status = run?.status ?? summary?.status ?? "idle";
  const strategy = run?.strategy ?? summary?.strategy ?? "unknown";
  const adapter = run?.config.adapter ?? summary?.adapter ?? "unknown";
  const updatedAt = run?.updatedAt ?? summary?.updatedAt;
  const waves = run?.waves.length;
  const agents = run?.agents ?? [];
  const agentTotal = agents.length || summary?.agents?.length || 0;
  const succeeded = agents.filter(
    (agent) => agent.status === "succeeded",
  ).length;
  const running = agents.filter((agent) => agent.status === "running").length;
  const failed = agents.filter((agent) => agent.status === "failed").length;
  const turns = agents.reduce((total, agent) => total + agent.turns, 0);
  const artifacts = run?.artifacts ?? [];
  const artifactIssues = artifacts.filter(
    (artifact) => artifact.state === "missing" || artifact.state === "invalid",
  ).length;
  const completion = agentTotal > 0 ? percent(succeeded, agentTotal) : 0;

  return (
    <header className="hero">
      <div className="hero-kicker">
        <span className="eyebrow">{strategy}</span>
        <span className="kicker-sep" aria-hidden="true">
          /
        </span>
        <span className="mono muted">{adapter}</span>
        <StatusPill status={status} />
        {run?.sealed ? <Tag>sealed</Tag> : null}
        {run?.stopped ? <Tag tone="warn">stopped</Tag> : null}
        {run?.revision !== undefined ? <Tag>rev {run.revision}</Tag> : null}
        {demo ? <Tag tone="warn">demo fixture</Tag> : null}
      </div>
      <div className="hero-heading">
        <div className="hero-title-block">
          <h1 className="hero-title" ref={headingRef} tabIndex={-1}>
            {name}
          </h1>
          <div className="hero-sub">
            <span className="mono">{id}</span>
            <CopyButton value={id} label="Copy run id" />
            <span className="hero-updated" title={absoluteTime(updatedAt)}>
              updated {relativeTime(updatedAt, now)}
            </span>
          </div>
        </div>
        <div className="hero-actions">
          <button
            type="button"
            className={`button${refreshing ? " is-spinning" : ""}`}
            onClick={onRefresh}
            aria-label="Refresh this run"
          >
            <Icon name="refresh" size={14} />
            Refresh
          </button>
        </div>
      </div>
      <div className="metrics">
        <Metric
          value={
            run
              ? String(agentTotal)
              : summary?.agents
                ? String(summary.agents.length)
                : "—"
          }
          label="Steps"
          detail={
            run
              ? agentTotal > 0
                ? `${succeeded} done${running > 0 ? ` · ${running} running` : ""}${failed > 0 ? ` · ${failed} failed` : ""}`
                : "no step data"
              : summary?.agents
                ? "loading step detail"
                : "no step data"
          }
        />
        <Metric
          value={run ? String(turns) : "—"}
          label="Turns"
          detail={
            run
              ? agents.length > 0
                ? "persisted across steps"
                : "no turns recorded"
              : "loading"
          }
        />
        <Metric
          value={waves === undefined ? "—" : String(waves)}
          label="Waves"
          detail={waves === undefined ? "no wave data" : count(waves, "phase")}
        />
        <Metric
          value={run ? String(artifacts.length) : "—"}
          label="Artifacts"
          detail={
            run
              ? artifactIssues > 0
                ? `${artifactIssues} issue${artifactIssues === 1 ? "" : "s"}`
                : "all accounted for"
              : "no artifact data"
          }
          tone={artifactIssues > 0 ? "bad" : undefined}
        />
      </div>
      <div className="hero-progress">
        <div
          className="progress-track"
          role="progressbar"
          aria-label="Step completion"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={completion}
        >
          <span style={{ width: `${completion}%` }} />
        </div>
        <span className="mono">
          {run
            ? agentTotal > 0
              ? `${completion}% complete`
              : "no steps"
            : "loading steps"}
        </span>
      </div>
    </header>
  );
}

function Metric({
  value,
  label,
  detail,
  tone,
}: {
  value: string;
  label: string;
  detail: string;
  tone?: "bad";
}) {
  return (
    <div className={`metric${tone ? ` tone-${tone}` : ""}`}>
      <span className="metric-value mono">{value}</span>
      <span className="metric-label">{label}</span>
      <span className="metric-detail">{detail}</span>
    </div>
  );
}

function RunSection({
  section,
  run,
  bootstrap,
  activity,
  board,
  linked,
  selectedAgentId,
  selectedTaskId,
  onSelectAgent,
  onSelectTask,
  onOpenTasks,
  online,
  lastUpdated,
  now,
  refreshKey,
}: {
  section: import("./model").PresentationSection;
  run: RunDetail;
  bootstrap: Bootstrap | null;
  activity: PagedView<ActivityEvent>;
  board: import("./sections").ResourceView<import("./model").BoardData>;
  linked: import("./sections").ResourceView<import("./model").RunTasks>;
  selectedAgentId: string | null;
  selectedTaskId: string | null;
  onSelectAgent: (id: string) => void;
  onSelectTask: (id: string) => void;
  onOpenTasks: () => void;
  online: boolean;
  lastUpdated: number | null;
  now: number;
  refreshKey: number;
}) {
  const moduleInfo = bootstrap?.modules.find(
    (module) =>
      module.id === section.module ||
      module.section?.id === section.id ||
      module.section?.module === section.module,
  );
  const meta = sectionMeta(section.kind, run, activity, board, linked);
  return (
    <section
      className="section"
      id={`section-${section.id}`}
      data-kind={section.kind}
      aria-labelledby={`section-title-${section.id}`}
    >
      <div className="section-head">
        <h2 className="section-title" id={`section-title-${section.id}`}>
          {section.title}
        </h2>
        {meta ? <span className="section-meta mono">{meta}</span> : null}
        {section.kind === "tasks" ? (
          <button
            type="button"
            className="button small section-action"
            onClick={onOpenTasks}
          >
            Open board
          </button>
        ) : null}
        {section.kind === "module" ? (
          <span className="section-meta mono section-module">
            {section.module ?? moduleInfo?.id ?? "module"}
          </span>
        ) : null}
      </div>
      <div className="section-body">
        {section.kind === "overview" ? (
          <OverviewSection run={run} now={now} />
        ) : null}
        {section.kind === "timeline" ? (
          <TimelineSection
            run={run}
            selectedAgentId={selectedAgentId}
            onSelectAgent={onSelectAgent}
          />
        ) : null}
        {section.kind === "agents" ? (
          <AgentsSection
            run={run}
            selectedAgentId={selectedAgentId}
            onSelectAgent={onSelectAgent}
          />
        ) : null}
        {section.kind === "goals" ? (
          <GoalsSection
            run={run}
            selectedAgentId={selectedAgentId}
            onSelectAgent={onSelectAgent}
          />
        ) : null}
        {section.kind === "tasks" ? (
          <TasksSection
            linked={linked}
            board={board}
            selectedTaskId={selectedTaskId}
            onSelectTask={onSelectTask}
          />
        ) : null}
        {section.kind === "activity" ? (
          <ActivitySection
            run={run}
            activity={activity}
            selectedAgentId={selectedAgentId}
            onSelectAgent={onSelectAgent}
          />
        ) : null}
        {section.kind === "artifacts" ? <ArtifactsSection run={run} /> : null}
        {section.kind === "diagnostics" ? (
          <DiagnosticsSection
            run={run}
            bootstrap={bootstrap}
            online={online}
            lastUpdated={lastUpdated}
            now={now}
            modules={bootstrap?.modules ?? []}
          />
        ) : null}
        {section.kind === "module" ? (
          <ModuleSection
            section={section}
            module={moduleInfo}
            refreshKey={refreshKey}
          />
        ) : null}
      </div>
    </section>
  );
}

function sectionMeta(
  kind: import("./model").SectionKind,
  run: RunDetail,
  activity: PagedView<ActivityEvent>,
  board: import("./sections").ResourceView<import("./model").BoardData>,
  linked: import("./sections").ResourceView<import("./model").RunTasks>,
): string | undefined {
  switch (kind) {
    case "timeline":
      return count(run.waves.length, "wave");
    case "agents":
      return count(run.agents.length, "step");
    case "goals": {
      const total = run.goals.length > 0 ? run.goals.length : run.agents.length;
      return count(total, "goal");
    }
    case "tasks": {
      const linkedTotal =
        linked.data?.state === "available"
          ? linked.data.tasks.length
          : undefined;
      const total = linkedTotal ?? board.data?.tasks.length;
      return total === undefined ? "tasks" : count(total, "task");
    }
    case "activity":
      return activity.items.length > 0
        ? `${activity.items.length} loaded`
        : "no events loaded";
    case "artifacts": {
      const issues = run.artifacts.filter(
        (artifact) =>
          artifact.state === "missing" || artifact.state === "invalid",
      ).length;
      return issues > 0
        ? `${issues} issues`
        : count(run.artifacts.length, "artifact");
    }
    case "diagnostics":
      return run.status === "failed" ? "attention" : undefined;
    default:
      return undefined;
  }
}
