import type {
  PresentationConfiguration,
  PresentationSection,
  Strategy,
} from "@nones/agentflow-core";

/**
 * Presentation is data only. Nothing in this module affects compilation,
 * scheduling, persistence or the daemon protocol; an unknown or historical
 * strategy simply receives the generic view.
 */

const SECTION_KINDS: ReadonlySet<string> = new Set([
  "overview",
  "timeline",
  "agents",
  "goals",
  "tasks",
  "activity",
  "diagnostics",
  "artifacts",
  "module",
]);

const LAYOUTS: ReadonlySet<string> = new Set(["workflow", "agents", "goals"]);

const GENERIC_SECTIONS: readonly PresentationSection[] = [
  { id: "overview", title: "Overview", kind: "overview" },
  { id: "timeline", title: "Timeline", kind: "timeline" },
  { id: "agents", title: "Agents", kind: "agents" },
  { id: "activity", title: "Activity", kind: "activity" },
  { id: "artifacts", title: "Artifacts", kind: "artifacts" },
  { id: "diagnostics", title: "Diagnostics", kind: "diagnostics" },
];

const BUILT_IN: Record<string, PresentationConfiguration> = {
  workflow: {
    title: "Workflow",
    layout: "workflow",
    sections: [
      { id: "overview", title: "Overview", kind: "overview" },
      { id: "timeline", title: "Timeline", kind: "timeline" },
      { id: "agents", title: "Agents", kind: "agents" },
      { id: "tasks", title: "Tasks", kind: "tasks" },
      { id: "activity", title: "Activity", kind: "activity" },
      { id: "artifacts", title: "Artifacts", kind: "artifacts" },
      { id: "diagnostics", title: "Diagnostics", kind: "diagnostics" },
    ],
  },
  agent: {
    title: "Agent",
    layout: "agents",
    sections: [
      { id: "overview", title: "Overview", kind: "overview" },
      { id: "timeline", title: "Timeline", kind: "timeline" },
      { id: "agents", title: "Agents", kind: "agents" },
      { id: "activity", title: "Activity", kind: "activity" },
      { id: "artifacts", title: "Artifacts", kind: "artifacts" },
      { id: "diagnostics", title: "Diagnostics", kind: "diagnostics" },
    ],
  },
  goal: {
    title: "Goal",
    layout: "goals",
    sections: [
      { id: "overview", title: "Overview", kind: "overview" },
      { id: "timeline", title: "Timeline", kind: "timeline" },
      { id: "agents", title: "Agents", kind: "agents" },
      { id: "goals", title: "Goals", kind: "goals" },
      { id: "activity", title: "Activity", kind: "activity" },
      { id: "artifacts", title: "Artifacts", kind: "artifacts" },
      { id: "diagnostics", title: "Diagnostics", kind: "diagnostics" },
    ],
  },
};

/** The generic view used for unknown and historical strategies. */
export function genericPresentation(): PresentationConfiguration {
  return {
    title: "Run",
    layout: "workflow",
    sections: cloneSections(GENERIC_SECTIONS),
  };
}

export function cloneSections(
  sections: readonly PresentationSection[],
): PresentationSection[] {
  return sections.map((section) => ({ ...section }));
}

/**
 * Resolve the full map advertised at bootstrap. Precedence is deliberately
 * shallow per strategy id:
 *   generic/built-in defaults -> registered strategy metadata ->
 *   merged global/project/explicit configuration.
 */
export function resolvePresentationMap(
  strategies: readonly Strategy[] = [],
  configured: Record<string, PresentationConfiguration> | undefined = undefined,
): Record<string, PresentationConfiguration> {
  const result: Record<string, PresentationConfiguration> = {};

  for (const [id, value] of Object.entries(BUILT_IN)) {
    result[id] = cloneConfiguration(value);
  }

  for (const strategy of strategies) {
    if (
      strategy === null ||
      typeof strategy !== "object" ||
      typeof strategy.id !== "string" ||
      strategy.id.trim() === ""
    )
      continue;
    const metadata = sanitizeConfiguration(strategy.presentationConfiguration);
    if (metadata === undefined) continue;
    result[strategy.id] = mergeConfiguration(
      result[strategy.id] ?? { ...genericPresentation() },
      metadata,
    );
  }

  for (const [id, value] of Object.entries(configured ?? {})) {
    if (id === "__proto__" || id.trim() === "") continue;
    const metadata = sanitizeConfiguration(value);
    if (metadata === undefined) continue;
    result[id] = mergeConfiguration(
      result[id] ?? { ...genericPresentation() },
      metadata,
    );
  }

  return result;
}

/** Resolve one strategy, falling back to the generic view. */
export function resolvePresentation(
  presentation: Record<string, PresentationConfiguration>,
  strategyId: string,
): PresentationConfiguration {
  return cloneConfiguration(presentation[strategyId] ?? genericPresentation());
}

export function sanitizeConfiguration(
  value: unknown,
): PresentationConfiguration | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const result: PresentationConfiguration = {};
  if (typeof raw.title === "string" && raw.title.trim() !== "") {
    result.title = raw.title.length > 120 ? raw.title.slice(0, 120) : raw.title;
  }
  if (typeof raw.layout === "string" && LAYOUTS.has(raw.layout)) {
    result.layout = raw.layout as PresentationConfiguration["layout"];
  }
  if (Array.isArray(raw.sections)) {
    const sections: PresentationSection[] = [];
    const seen = new Set<string>();
    for (const entry of raw.sections) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const section = entry as Record<string, unknown>;
      if (
        typeof section.id !== "string" ||
        section.id.trim() === "" ||
        typeof section.title !== "string" ||
        section.title.trim() === "" ||
        typeof section.kind !== "string" ||
        !SECTION_KINDS.has(section.kind)
      )
        continue;
      const id = section.id.slice(0, 120);
      if (seen.has(id)) continue;
      seen.add(id);
      sections.push({
        id,
        title: section.title.slice(0, 120),
        kind: section.kind as PresentationSection["kind"],
        ...(typeof section.module === "string" && section.module.trim() !== ""
          ? { module: section.module.slice(0, 120) }
          : {}),
      });
    }
    result.sections = sections;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function mergeConfiguration(
  base: PresentationConfiguration,
  incoming: PresentationConfiguration,
): PresentationConfiguration {
  return {
    ...base,
    ...incoming,
    // A supplied `sections` array replaces the earlier array, including `[]`.
    ...(incoming.sections === undefined
      ? {}
      : { sections: cloneSections(incoming.sections) }),
  };
}

function cloneConfiguration(
  value: PresentationConfiguration,
): PresentationConfiguration {
  return {
    ...value,
    ...(value.sections === undefined
      ? {}
      : { sections: cloneSections(value.sections) }),
  };
}
