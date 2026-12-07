import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  combineRunLists,
  fallbackPresentation,
  hasMeaningfulValue,
  inspectorTabForQuery,
  mergeActivity,
  mergeHistory,
  nextRunSelection,
  normalizeActivityPage,
  normalizeBoard,
  normalizeBoardTaskDetail,
  normalizeBootstrap,
  normalizeHistoryPage,
  normalizeInspectorTab,
  normalizeQuery,
  normalizeRunDetail,
  normalizeRunTasks,
  normalizeRuns,
  preferredAgentId,
  presentationFor,
  runStepProgress,
  type ActivityEvent,
  type Bootstrap,
  type HistoryMessage,
  type RunDetail,
  type RunListMode,
  type RunSelectionSource,
  type RunSummary,
} from "./model";
import { absoluteTime, count, percent, relativeTime, shortId } from "./format";
import { useNow, useOnline, usePaged, usePolling, useResource } from "./hooks";
import { Inspector } from "./inspector";
import {
  ActivitySection,
  AgentsSection,
  ArtifactStrip,
  ArtifactsSection,
  DiagnosticsSection,
  GoalsSection,
  ModuleSection,
  OverviewSection,
  TasksSection,
  TimelineSection,
  type PagedView,
  type ResourceView,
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
  statusLabel,
  type IconName,
} from "./ui";

type Pane = "runs" | "run" | "inspector";

const COMPACT_QUERY = "(max-width: 1180px)";

const PANES: Array<{ id: Pane; label: string; icon: IconName }> = [
  { id: "runs", label: "Runs", icon: "pulse" },
  { id: "run", label: "Workflow", icon: "workflow" },
  { id: "inspector", label: "Step", icon: "agents" },
];

const INSPECTOR_TABS = ["conversation", "activity", "details"] as const;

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
    (query.tab !== undefined &&
      normalizeInspectorTab(query.tab) !== "conversation")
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

const REFRESH_MS = 8000;

export function App() {
  const initial = useMemo(() => normalizeQuery(window.location.search), []);
  const [mode, setMode] = useState<RunListMode>(
    initial.mode ?? (initial.run ? "all" : "running"),
  );
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState(inspectorTabForQuery(initial));
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    initial.run ?? null,
  );
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    initial.agent ?? null,
  );
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    initial.task ?? null,
  );
  const [inspectorOpen, setInspectorOpen] = useState(
    Boolean(
      initial.agent ||
      initial.task ||
      (initial.tab !== undefined &&
        normalizeInspectorTab(initial.tab) !== "conversation") ||
      new URLSearchParams(window.location.search).get("pane") === "inspector",
    ),
  );
  const [detailsOpen, setDetailsOpen] = useState(false);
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
  const selectionSourceRef = useRef<RunSelectionSource | null>(
    initial.run ? "explicit" : null,
  );
  const paneTouchedRef = useRef(false);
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
  const runningRuns = useResource(
    "/api/runs?status=running&limit=100",
    normalizeRuns,
    refreshKey,
  );
  const allRuns = useResource("/api/runs?limit=100", normalizeRuns, refreshKey);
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

  const runningList = useMemo(() => {
    if (runningRuns.data !== null) return runningRuns.data;
    // If the additive query failed, do not invent running work; the newest
    // history page is only a fallback for displaying honest labels.
    return (allRuns.data ?? []).filter((run) => run.status === "running");
  }, [runningRuns.data, allRuns.data]);
  const combinedRuns = useMemo(
    () => combineRunLists(runningList, allRuns.data ?? []),
    [runningList, allRuns.data],
  );
  const modeRuns = mode === "running" ? runningList : combinedRuns;
  const filteredRuns = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (query === "") return modeRuns;
    return modeRuns.filter((run) =>
      [run.name ?? "", run.id, run.strategy, run.adapter]
        .join(" ")
        .toLowerCase()
        .includes(query),
    );
  }, [modeRuns, search]);

  const activeSummary = useMemo(
    () => combinedRuns.find((run) => run.id === selectedRunId) ?? null,
    [combinedRuns, selectedRunId],
  );
  const presentation = useMemo(
    () => presentationFor(detail.data, activeSummary, bootstrap.data),
    [detail.data, activeSummary, bootstrap.data],
  );
  const sections =
    presentation.sections === undefined
      ? (fallbackPresentation().sections ?? [])
      : presentation.sections;
  const primarySections = useMemo(() => {
    if (presentation.sections === undefined) {
      return [
        { id: "timeline", title: "Workflow", kind: "timeline" },
        { id: "artifacts", title: "Artifacts", kind: "artifacts" },
      ] satisfies import("./model").PresentationSection[];
    }
    return sections.filter(
      (section) => section.kind === "timeline" || section.kind === "artifacts",
    );
  }, [presentation.sections, sections]);
  const detailsSections = useMemo(
    () =>
      sections.filter((section) =>
        detailsSectionHasContent(
          section,
          runDetail,
          activity.items.length,
          activity.error !== null,
          board,
          runTasks,
          bootstrap.data?.modules ?? [],
        ),
      ),
    [
      sections,
      runDetail,
      activity.items.length,
      activity.error,
      board,
      runTasks,
      bootstrap.data,
    ],
  );
  const hasDetails = detailsSections.length > 0;
  const hasArtifacts =
    (runDetail?.artifacts.length ?? 0) > 0 &&
    primarySections.some((section) => section.kind === "artifacts");

  useEffect(() => {
    if (!runningRuns.data && !allRuns.data) return;
    const decision = nextRunSelection({
      source: selectionSourceRef.current,
      mode,
      currentId: selectedRunId,
      running: runningList,
      all: combinedRuns,
    });
    if (decision.keep) return;
    if (decision.id === selectedRunId) return;
    setSelectedRunId(decision.id);
    selectionSourceRef.current = decision.id === null ? null : "auto";
    setSelectedAgentId(null);
    setSelectedTaskId(null);
    setTab("conversation");
    if (
      decision.id !== null &&
      compactRef.current &&
      !paneTouchedRef.current &&
      paneRef.current === "runs"
    ) {
      setPane("run");
    }
  }, [
    runningRuns.data,
    allRuns.data,
    runningList,
    combinedRuns,
    mode,
    selectedRunId,
  ]);

  useEffect(() => {
    if (!inspectorOpen) return;
    const agents = detail.data?.agents ?? [];
    if (agents.length === 0) {
      if (selectedAgentId !== null) setSelectedAgentId(null);
      return;
    }
    if (selectedAgentId && agents.some((agent) => agent.id === selectedAgentId))
      return;
    setSelectedAgentId(preferredAgentId(agents, selectedAgentId));
  }, [inspectorOpen, detail.data, selectedAgentId]);

  useEffect(() => {
    const params = new URLSearchParams();
    const persistRun =
      selectedRunId !== null &&
      (selectionSourceRef.current === "explicit" ||
        selectionSourceRef.current === "user" ||
        selectedAgentId !== null ||
        selectedTaskId !== null);
    if (persistRun && selectedRunId) params.set("run", selectedRunId);
    if (selectedAgentId) params.set("agent", selectedAgentId);
    if (mode === "all") params.set("mode", "all");
    if (tab !== "conversation") params.set("tab", tab);
    if (selectedTaskId) params.set("task", selectedTaskId);
    if (inspectorOpen) params.set("pane", "inspector");
    else if (pane === "runs" && paneTouchedRef.current)
      params.set("pane", "runs");
    const next = `${window.location.pathname}${params.toString() ? `?${params}` : ""}`;
    if (`${window.location.pathname}${window.location.search}` !== next) {
      window.history.replaceState(null, "", next);
    }
  }, [
    selectedRunId,
    selectedAgentId,
    mode,
    tab,
    selectedTaskId,
    inspectorOpen,
    pane,
  ]);

  useEffect(() => {
    const onPopState = () => {
      const query = normalizeQuery(window.location.search);
      const hasRun = Boolean(query.run);
      selectionSourceRef.current = hasRun ? "explicit" : null;
      setMode(query.mode ?? (hasRun ? "all" : "running"));
      setTab(inspectorTabForQuery(query));
      setSelectedRunId(query.run ?? null);
      setSelectedAgentId(query.agent ?? null);
      setSelectedTaskId(query.task ?? null);
      setInspectorOpen(
        Boolean(
          query.agent ||
          query.task ||
          (query.tab !== undefined &&
            normalizeInspectorTab(query.tab) !== "conversation") ||
          new URLSearchParams(window.location.search).get("pane") ===
            "inspector",
        ),
      );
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
      runningRuns.at,
      allRuns.at,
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
    runningRuns.at,
    allRuns.at,
    detail.at,
    activity.at,
    history.at,
    board.at,
    runTasks.at,
    agentTasks.at,
    bootstrap.at,
  ]);

  const refreshing =
    runningRuns.refreshing ||
    allRuns.refreshing ||
    detail.refreshing ||
    board.refreshing ||
    activity.refreshing ||
    runTasks.refreshing;

  const apiError = allRuns.error ?? runningRuns.error ?? bootstrap.error;
  const runningUnavailable =
    runningRuns.error !== null && runningRuns.data === null;
  const connectionStatus =
    !online || apiError ? "failed" : detail.loading ? "pending" : "running";

  const focusPane = useCallback((target: Pane) => {
    paneTouchedRef.current = true;
    setPane(target);
    if (compactRef.current) setFocusTick((value) => value + 1);
  }, []);

  const openInspector = useCallback(() => {
    const entering = !inspectorOpen || paneRef.current !== "inspector";
    setInspectorOpen(true);
    paneRef.current = "inspector";
    paneTouchedRef.current = true;
    setPane("inspector");
    if (compactRef.current && entering) {
      setFocusTick((value) => value + 1);
    }
  }, [inspectorOpen]);

  const closeInspector = useCallback(() => {
    setInspectorOpen(false);
    setSelectedAgentId(null);
    setSelectedTaskId(null);
    setTab("conversation");
    setPane("run");
    paneTouchedRef.current = true;
  }, []);

  const selectRun = useCallback(
    (id: string) => {
      selectionSourceRef.current = "user";
      setSelectedRunId(id);
      setSelectedAgentId(null);
      setSelectedTaskId(null);
      setTab("conversation");
      setInspectorOpen(false);
      setDetailsOpen(false);
      mainRef.current?.scrollTo({ top: 0, behavior: "auto" });
      focusPane("run");
    },
    [focusPane],
  );

  const selectAgent = useCallback(
    (id: string) => {
      if (selectedRunId !== null) selectionSourceRef.current = "user";
      setSelectedAgentId(id);
      setTab("conversation");
      openInspector();
    },
    [openInspector, selectedRunId],
  );

  const selectTask = useCallback(
    (id: string) => {
      if (selectedRunId !== null) selectionSourceRef.current = "user";
      setSelectedTaskId(id);
      setTab("details");
      openInspector();
    },
    [openInspector, selectedRunId],
  );

  const openInspectorTab = useCallback(
    (nextTab: string) => {
      setTab(normalizeInspectorTab(nextTab));
      openInspector();
    },
    [openInspector],
  );

  const changeMode = useCallback((next: RunListMode) => {
    setMode(next);
    if (
      selectionSourceRef.current === "explicit" ||
      selectionSourceRef.current === "user"
    ) {
      paneTouchedRef.current = true;
      setPane("runs");
      return;
    }
    selectionSourceRef.current = null;
    setSelectedRunId(null);
    setSelectedAgentId(null);
    setSelectedTaskId(null);
    setTab("conversation");
    setInspectorOpen(false);
    paneTouchedRef.current = true;
    setPane("runs");
  }, []);

  const showRecent = useCallback(() => {
    selectionSourceRef.current = null;
    setMode("all");
    setSelectedRunId(null);
    setSelectedAgentId(null);
    setSelectedTaskId(null);
    setTab("conversation");
    setInspectorOpen(false);
    setPane("run");
    paneTouchedRef.current = true;
  }, []);

  const clearSearch = useCallback(() => setSearch(""), []);

  const projectLabel =
    bootstrap.data?.project.name ??
    bootstrap.data?.project.dir ??
    activeSummary?.project?.name ??
    activeSummary?.project?.dir;

  return (
    <div
      className="app"
      data-pane={pane}
      data-inspector={inspectorOpen ? "open" : "closed"}
    >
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
        onSelect={(target) => {
          paneTouchedRef.current = true;
          if (target === "inspector") setInspectorOpen(true);
          setPane(target);
        }}
        showInspector={inspectorOpen || selectedAgentId !== null}
        runs={filteredRuns.length}
        demo={bootstrap.data?.demo.enabled ?? false}
        navRef={compactNavRef}
      />
      <RunRail
        containerRef={railRef}
        mode={mode}
        onMode={changeMode}
        runningCount={runningList.length}
        recentCount={combinedRuns.length}
        search={search}
        onSearch={setSearch}
        onClearSearch={clearSearch}
        runs={filteredRuns}
        totalRuns={modeRuns.length}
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
        onShowRecent={showRecent}
        runningUnavailable={runningUnavailable}
      />

      <main className="main" id="main" ref={mainRef} tabIndex={-1}>
        <div className="main-content">
          {!online || apiError ? (
            <div className="alert alert-warn banner" role="alert">
              <Icon name="alert" size={15} />
              <span>
                {!online
                  ? "This browser is offline. Showing the last loaded state."
                  : allRuns.data
                    ? `Refresh failed: ${apiError}. Showing the last loaded state.`
                    : `Cannot reach the AgentFlow daemon: ${apiError}`}
              </span>
              <button type="button" className="button small" onClick={refresh}>
                Retry
              </button>
            </div>
          ) : null}

          {bootstrap.error && allRuns.data ? (
            <div className="alert alert-warn banner" role="status">
              <Icon name="alert" size={15} />
              <span>
                Presentation metadata unavailable; using fallback sections.
              </span>
            </div>
          ) : null}

          {(allRuns.loading && allRuns.data === null) ||
          (runningRuns.loading && runningRuns.data === null) ? (
            <div className="main-loading">
              <Skeleton lines={3} className="hero-skeleton" />
              <Skeleton lines={9} />
            </div>
          ) : selectedRunId === null ? (
            <div className="main-empty">
              {runningUnavailable ? (
                <StateBlock
                  kind="error"
                  title="Running workflows could not be loaded"
                  detail={runningRuns.error ?? "The running filter failed."}
                  actionLabel="Retry"
                  onAction={runningRuns.retry}
                />
              ) : mode === "running" ? (
                filteredRuns.length === 0 && search.trim() !== "" ? (
                  <StateBlock
                    kind="empty"
                    title="No running workflows match"
                    detail="Clear the search to see every running workflow."
                    actionLabel="Clear search"
                    onAction={clearSearch}
                  />
                ) : (
                  <StateBlock
                    kind="empty"
                    title="No workflows running"
                    detail="Nothing is executing in this project right now. Recent and completed runs are still available."
                    actionLabel="Show recent runs"
                    onAction={showRecent}
                  />
                )
              ) : allRuns.error && !allRuns.data ? (
                <StateBlock
                  kind="error"
                  title="Runs could not be loaded"
                  detail={allRuns.error}
                  actionLabel="Retry"
                  onAction={allRuns.retry}
                />
              ) : allRuns.data && allRuns.data.length === 0 ? (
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
                  title="No runs match"
                  detail="No persisted runs match this search."
                  actionLabel="Clear search"
                  onAction={clearSearch}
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
                hasArtifacts={hasArtifacts}
                hasDetails={hasDetails}
                detailsOpen={detailsOpen}
                onToggleDetails={() => setDetailsOpen((value) => !value)}
                onArtifacts={() => {
                  document
                    .getElementById("artifacts")
                    ?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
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
                  {detail.errorStatus === 404 ? (
                    <StateBlock
                      kind="error"
                      title="Run not found in this project"
                      detail={`No persisted run matches ${selectedRunId} in the selected project and state directory. Deep links are never redirected to another run.`}
                      actionLabel="Show recent runs"
                      onAction={showRecent}
                    />
                  ) : (
                    <StateBlock
                      kind="error"
                      title="Run snapshot unavailable"
                      detail={detail.error}
                      actionLabel="Retry"
                      onAction={detail.retry}
                    />
                  )}
                </div>
              ) : null}
              {detail.loading && !detail.data ? (
                <div className="section">
                  <Skeleton lines={8} />
                </div>
              ) : null}
              {runDetail ? (
                <>
                  {primarySections.map((section) =>
                    section.kind === "timeline" ? (
                      <section
                        className="workflow-section"
                        key={section.id}
                        aria-labelledby={`workflow-title-${section.id}`}
                      >
                        <div className="section-head">
                          <h2
                            className="section-title"
                            id={`workflow-title-${section.id}`}
                          >
                            {section.title}
                          </h2>
                          <span className="section-meta">
                            {count(runDetail.waves.length, "wave")}
                          </span>
                        </div>
                        <TimelineSection
                          run={runDetail}
                          selectedAgentId={selectedAgentId}
                          onSelectAgent={selectAgent}
                        />
                      </section>
                    ) : section.kind === "artifacts" &&
                      runDetail.artifacts.length > 0 ? (
                      <ArtifactStrip
                        key={section.id}
                        title={section.title}
                        artifacts={runDetail.artifacts}
                      />
                    ) : null,
                  )}
                  {detailsOpen && hasDetails ? (
                    <div className="run-details" id="run-details">
                      <div className="section-head">
                        <h2 className="section-title">Details</h2>
                        <button
                          type="button"
                          className="button small section-action"
                          onClick={() => setDetailsOpen(false)}
                        >
                          Hide details
                        </button>
                      </div>
                      <div className="sections">
                        {detailsSections.map((section) => (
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
                            onOpenTasks={() => openInspectorTab("details")}
                            online={online}
                            lastUpdated={lastUpdated}
                            now={now}
                            refreshKey={refreshKey}
                          />
                        ))}
                      </div>
                    </div>
                  ) : null}
                </>
              ) : null}
            </>
          )}
        </div>
      </main>

      {inspectorOpen ? (
        <div className="inspector-slot" id="pane-inspector" tabIndex={-1}>
          <Inspector
            run={detail.data}
            agents={detail.data?.agents ?? []}
            selectedAgent={activeAgent}
            selectedAgentId={selectedAgentId}
            onSelectAgent={selectAgent}
            tab={tab}
            onTabChange={openInspectorTab}
            onClose={closeInspector}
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
      ) : null}
    </div>
  );
}

function CompactNav({
  pane,
  onSelect,
  runs,
  demo,
  showInspector,
  navRef,
}: {
  pane: Pane;
  onSelect: (pane: Pane) => void;
  runs: number;
  demo: boolean;
  showInspector: boolean;
  navRef: RefObject<HTMLElement | null>;
}) {
  const panes = PANES.filter(
    (item) => item.id !== "inspector" || showInspector,
  );
  const refs = useRef(new Map<Pane, HTMLButtonElement>());
  const move = (direction: 1 | -1) => {
    const index = Math.max(
      0,
      panes.findIndex((item) => item.id === pane),
    );
    const next = panes[(index + direction + panes.length) % panes.length];
    if (!next) return;
    onSelect(next.id);
    refs.current.get(next.id)?.focus();
  };
  const activate = (index: number) => {
    const next = panes[index];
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
        {panes.map((item, index) => (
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
                activate(panes.length - 1);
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
  mode,
  onMode,
  runningCount,
  recentCount,
  search,
  onSearch,
  onClearSearch,
  runs,
  totalRuns,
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
  onShowRecent,
  runningUnavailable,
}: {
  containerRef: RefObject<HTMLElement | null>;
  mode: RunListMode;
  onMode: (mode: RunListMode) => void;
  runningCount: number;
  recentCount: number;
  search: string;
  onSearch: (value: string) => void;
  onClearSearch: () => void;
  runs: RunSummary[];
  totalRuns: number;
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
  onShowRecent: () => void;
  runningUnavailable: boolean;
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
          <span className="brand-sub">workflows</span>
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

      <div className="run-mode" role="group" aria-label="Run scope">
        <button
          type="button"
          className={`run-mode-button${mode === "running" ? " is-active" : ""}`}
          aria-pressed={mode === "running"}
          onClick={() => onMode("running")}
        >
          <StatusDot status="running" pulse={runningCount > 0} />
          <span>Running</span>
          <span className="run-mode-count">{runningCount}</span>
        </button>
        <button
          type="button"
          className={`run-mode-button${mode === "all" ? " is-active" : ""}`}
          aria-pressed={mode === "all"}
          onClick={() => onMode("all")}
        >
          <span className="run-mode-dot" aria-hidden="true" />
          <span>Recent</span>
          <span className="run-mode-count">{recentCount}</span>
        </button>
      </div>

      <div className="rail-runs">
        <div className="rail-section-head">
          <span>{mode === "running" ? "Running now" : "Recent runs"}</span>
          <span className="mono">{runs.length}</span>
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
              onClick={onClearSearch}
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
                  <span
                    className={`run-meta run-status tone-${run.status === "running" ? "live" : run.status === "failed" ? "bad" : run.status === "completed" ? "good" : run.status === "paused" ? "warn" : "idle"}`}
                  >
                    {statusLabel(run.status)}
                    <span className="sep">·</span>
                    {run.strategy}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>

        {runs.length === 0 ? (
          <div className="rail-empty">
            {search.trim() !== "" ? (
              <>
                <p>No runs match this search.</p>
                <button
                  type="button"
                  className="button small"
                  onClick={onClearSearch}
                >
                  Clear search
                </button>
              </>
            ) : mode === "running" ? (
              <>
                <p>No workflows running.</p>
                <button
                  type="button"
                  className="button small"
                  onClick={onShowRecent}
                >
                  Show recent runs
                </button>
              </>
            ) : totalRuns === 0 ? (
              <p>No runs recorded.</p>
            ) : (
              <p>No runs match.</p>
            )}
          </div>
        ) : null}
        {runningUnavailable && mode === "running" ? (
          <p className="inline-error" role="alert">
            Running list could not be refreshed; recent data may be incomplete.
          </p>
        ) : null}
      </div>

      <div className="rail-footer">
        <div className="rail-connection">
          <StatusDot status={!online || apiError ? "failed" : "running"} />
          <span>{!online ? "Offline" : apiError ? "API error" : "Live"}</span>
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
  hasArtifacts,
  hasDetails,
  detailsOpen,
  onToggleDetails,
  onArtifacts,
  onRefresh,
  headingRef,
}: {
  summary: RunSummary | null;
  run: RunDetail | null;
  demo: boolean;
  now: number;
  refreshing: boolean;
  hasArtifacts: boolean;
  hasDetails: boolean;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onArtifacts: () => void;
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
  const agents = run?.agents ?? [];
  const progress = runStepProgress(agents);
  const completion =
    progress.total > 0 ? percent(progress.done, progress.total) : 0;
  const artifacts = run?.artifacts ?? [];
  const artifactIssues = artifacts.filter(
    (artifact) => artifact.state === "missing" || artifact.state === "invalid",
  ).length;
  const statusCopy =
    status === "running"
      ? progress.running > 0
        ? `${progress.running} ${progress.running === 1 ? "step" : "steps"} running`
        : "Run is running"
      : status === "failed"
        ? progress.failed > 0
          ? `${progress.failed} ${progress.failed === 1 ? "step" : "steps"} failed`
          : "Run failed"
        : status === "paused"
          ? "Paused — waiting for the operator"
          : status === "completed"
            ? progress.total > 0
              ? `All ${progress.total} ${progress.total === 1 ? "step" : "steps"} settled`
              : "Run completed"
            : status === "idle"
              ? "Open — no turn is executing"
              : status === "cancelled"
                ? "Run cancelled"
                : "Status unavailable";

  return (
    <header className="hero run-header">
      <div className="hero-kicker">
        <span className="eyebrow">{strategy}</span>
        <span className="kicker-sep" aria-hidden="true">
          /
        </span>
        <span className="mono muted">{adapter}</span>
        {run?.sealed ? <Tag>sealed</Tag> : null}
        {run?.stopped ? <Tag tone="warn">stopped</Tag> : null}
        {demo ? <Tag tone="warn">demo fixture</Tag> : null}
      </div>
      <div className="hero-heading">
        <div className="hero-title-block">
          <h1 className="hero-title" ref={headingRef} tabIndex={-1}>
            {name}
          </h1>
          <div className="hero-sub">
            <span className="mono">{shortId(id, 18)}</span>
            <CopyButton value={id} label="Copy run id" />
            <span className="hero-updated" title={absoluteTime(updatedAt)}>
              updated {relativeTime(updatedAt, now)}
            </span>
          </div>
        </div>
        <div className="hero-actions">
          {hasArtifacts ? (
            <button type="button" className="button" onClick={onArtifacts}>
              Artifacts
              <span
                className={`action-count${artifactIssues > 0 ? " is-bad" : ""}`}
              >
                {artifacts.length}
              </span>
            </button>
          ) : null}
          {hasDetails ? (
            <button
              type="button"
              className="button"
              aria-expanded={detailsOpen}
              aria-controls="run-details"
              onClick={onToggleDetails}
            >
              {detailsOpen ? "Hide details" : "Details"}
            </button>
          ) : null}
          <button
            type="button"
            className={`button icon-button${refreshing ? " is-spinning" : ""}`}
            onClick={onRefresh}
            aria-label="Refresh this run"
            title="Refresh (R)"
          >
            <Icon name="refresh" size={15} />
          </button>
        </div>
      </div>
      <div className="hero-status">
        <StatusPill status={status} />
        <span
          className={`hero-status-copy tone-${status === "running" ? "live" : status === "failed" ? "bad" : status === "completed" ? "good" : status === "paused" ? "warn" : "idle"}`}
        >
          {statusCopy}
        </span>
        {progress.total > 0 ? (
          <span className="hero-done">
            {progress.done} of {progress.total} done
          </span>
        ) : null}
      </div>
      {progress.total > 0 ? (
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
          <span className="mono">{completion}%</span>
        </div>
      ) : null}
    </header>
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

/**
 * Details only carries non-empty, meaningful data. The workflow, overview and
 * artifacts are primary; tasks and modules disappear when the optional
 * integration has nothing to show, while explicit errors remain visible.
 */
function detailsSectionHasContent(
  section: import("./model").PresentationSection,
  run: RunDetail | null,
  activityCount: number,
  activityError: boolean,
  board: ResourceView<import("./model").BoardData>,
  linked: ResourceView<import("./model").RunTasks>,
  modules: readonly import("./model").ModuleInfo[],
): boolean {
  if (run === null) return false;
  switch (section.kind) {
    case "timeline":
    case "agents":
    case "artifacts":
      return false;
    case "overview":
    case "diagnostics":
      return true;
    case "goals":
      return run.goals.length > 0;
    case "tasks": {
      const linkedTasks =
        linked.data?.state === "available" ? linked.data.tasks.length : 0;
      const boardTasks =
        board.data?.state === "available" ? board.data.tasks.length : 0;
      return (
        linkedTasks > 0 ||
        boardTasks > 0 ||
        linked.error !== null ||
        board.error !== null
      );
    }
    case "activity":
      return activityCount > 0 || activityError;
    case "module":
      return modules.some(
        (module) =>
          module.id === section.module ||
          module.section?.id === section.id ||
          module.section?.module === section.module,
      );
    default:
      return true;
  }
}
