import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { isRecord, isSensitiveKey } from "./model";
import { titleCase } from "./format";

export type IconName =
  | "workflow"
  | "agents"
  | "goals"
  | "search"
  | "refresh"
  | "chevron"
  | "alert"
  | "check"
  | "close"
  | "copy"
  | "tasks"
  | "pulse"
  | "terminal"
  | "clock"
  | "branch"
  | "external";

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, ReactNode> = {
    workflow: (
      <>
        <path d="M5 4v10a2 2 0 0 0 2 2h8" />
        <circle cx="5" cy="4" r="1.6" />
        <circle cx="15" cy="16" r="1.6" />
        <path d="M9 9h3a2 2 0 0 1 2 2v3" />
      </>
    ),
    agents: (
      <>
        <circle cx="8" cy="7" r="2.4" />
        <circle cx="16" cy="12" r="2.1" />
        <circle cx="7" cy="16" r="1.8" />
        <path d="M10 8.4l4 2.4M9.5 14.8l1.8-1.1M8 9.4v4.8" />
      </>
    ),
    goals: (
      <>
        <circle cx="12" cy="12" r="7.5" />
        <circle cx="12" cy="12" r="3.5" />
        <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3" />
      </>
    ),
    search: (
      <>
        <circle cx="10.5" cy="10.5" r="5.5" />
        <path d="M15 15l4.5 4.5" />
      </>
    ),
    refresh: (
      <>
        <path d="M19 8a7.5 7.5 0 1 0 .4 7" />
        <path d="M19 3.5V8h-4.5" />
      </>
    ),
    chevron: <path d="M8.5 5.5L15 12l-6.5 6.5" />,
    alert: (
      <>
        <path d="M12 3.5L21 20H3L12 3.5z" />
        <path d="M12 9v5M12 17.2v.3" />
      </>
    ),
    check: <path d="M5 12.5l4.2 4.2L19 6.8" />,
    close: <path d="M6 6l12 12M18 6L6 18" />,
    copy: (
      <>
        <rect x="8" y="8" width="11" height="11" rx="1.5" />
        <path d="M16 8V6.5A1.5 1.5 0 0 0 14.5 5h-9A1.5 1.5 0 0 0 4 6.5v9A1.5 1.5 0 0 0 5.5 17H8" />
      </>
    ),
    tasks: (
      <>
        <path d="M5 6h3M5 12h3M5 18h3" />
        <path d="M11 6h8M11 12h8M11 18h8" />
      </>
    ),
    pulse: <path d="M2.5 12h4l2.2-6 3.6 12 2.4-6h6.8" />,
    terminal: (
      <>
        <rect x="3" y="4.5" width="18" height="15" rx="2" />
        <path d="M7 10l2.5 2.5L7 15M12.5 15h4.5" />
      </>
    ),
    clock: (
      <>
        <circle cx="12" cy="12" r="8" />
        <path d="M12 7.5V12l3 2" />
      </>
    ),
    branch: (
      <>
        <circle cx="6" cy="5" r="1.8" />
        <circle cx="18" cy="6" r="1.8" />
        <circle cx="6" cy="19" r="1.8" />
        <path d="M6 6.8v10.4M7.8 6h6.2a4 4 0 0 1 4 4v0" />
      </>
    ),
    external: (
      <>
        <path d="M13 4h7v7M20 4l-8 8" />
        <path d="M19 14v4.5A1.5 1.5 0 0 1 17.5 20h-11A1.5 1.5 0 0 1 5 18.5v-11A1.5 1.5 0 0 1 6.5 6H11" />
      </>
    ),
  };
  return (
    <svg
      aria-hidden="true"
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  );
}

export function BrandMark() {
  return (
    <svg
      className="brand-mark"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <rect width="24" height="24" rx="5.5" fill="currentColor" />
      <path
        d="M7 16.5L12 7l2.1 4.2L17 8.5"
        fill="none"
        stroke="#141006"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="17" cy="8.5" r="1.5" fill="#141006" />
    </svg>
  );
}

export type Tone = "live" | "good" | "bad" | "warn" | "idle" | "muted";

export function statusTone(status: string): Tone {
  switch (status) {
    case "running":
      return "live";
    case "completed":
    case "succeeded":
      return "good";
    case "failed":
      return "bad";
    case "paused":
    case "blocked":
    case "interrupted":
      return "warn";
    case "cancelled":
    case "skipped":
      return "muted";
    default:
      return "idle";
  }
}

export function statusLabel(status: string): string {
  switch (status) {
    case "completed":
      return "Complete";
    case "succeeded":
      return "Succeeded";
    case "idle":
      return "Idle";
    case "running":
      return "Running";
    case "paused":
      return "Paused";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "pending":
      return "Pending";
    case "blocked":
      return "Blocked";
    case "interrupted":
      return "Interrupted";
    case "skipped":
      return "Skipped";
    default:
      return titleCase(status);
  }
}

/** Shorter step wording for the workflow rows. */
export function agentStatusLabel(status: string): string {
  if (status === "succeeded") return "Done";
  if (status === "pending") return "Waiting";
  return statusLabel(status);
}

export function StatusDot({
  status,
  pulse = false,
}: {
  status: string;
  pulse?: boolean;
}) {
  return (
    <span
      className={`status-dot tone-${statusTone(status)}${pulse ? " is-pulsing" : ""}`}
      aria-hidden="true"
    />
  );
}

export function StatusPill({
  status,
  label,
}: {
  status: string;
  label?: string;
}) {
  return (
    <span className={`status-pill tone-${statusTone(status)}`}>
      <span className="status-dot" aria-hidden="true" />
      {label ?? statusLabel(status)}
    </span>
  );
}

export function Tag({
  children,
  tone = "neutral",
  title,
}: {
  children: ReactNode;
  tone?: "neutral" | "accent" | "bad" | "warn" | "good";
  title?: string;
}) {
  return (
    <span className={`tag tone-${tone}`} title={title}>
      {children}
    </span>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="spinner" role={label ? "status" : undefined}>
      <span className="spinner-ring" aria-hidden="true" />
      {label ? <span className="sr-only">{label}</span> : null}
    </span>
  );
}

export function StateBlock({
  kind,
  title,
  detail,
  actionLabel,
  onAction,
}: {
  kind: "empty" | "error" | "loading";
  title: string;
  detail?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div
      className={`state-block state-${kind}`}
      role={kind === "error" ? "alert" : "status"}
    >
      <span className="state-icon" aria-hidden="true">
        {kind === "loading" ? (
          <Spinner />
        ) : (
          <Icon name={kind === "error" ? "alert" : "branch"} size={18} />
        )}
      </span>
      <div className="state-copy">
        <p className="state-title">{title}</p>
        {detail ? <p className="state-detail">{detail}</p> : null}
        {actionLabel && onAction ? (
          <button type="button" className="button small" onClick={onAction}>
            {actionLabel}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function Skeleton({
  lines = 3,
  className,
}: {
  lines?: number;
  className?: string;
}) {
  return (
    <div className={`skeleton ${className ?? ""}`} aria-hidden="true">
      {Array.from({ length: lines }, (_, index) => (
        <span
          key={index}
          className="skeleton-line"
          style={{ width: `${[92, 74, 84, 61, 88][index % 5]}%` }}
        />
      ))}
    </div>
  );
}

export interface TabItem {
  id: string;
  label: string;
  badge?: number;
}

export function Tabs({
  items,
  value,
  onChange,
  ariaLabel,
  idPrefix,
}: {
  items: TabItem[];
  value: string;
  onChange: (id: string) => void;
  ariaLabel: string;
  idPrefix: string;
}) {
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const move = (direction: 1 | -1) => {
    const index = Math.max(
      0,
      items.findIndex((item) => item.id === value),
    );
    const next = items[(index + direction + items.length) % items.length];
    if (!next) return;
    onChange(next.id);
    refs.current.get(next.id)?.focus();
  };
  return (
    <div className="tabs" role="tablist" aria-label={ariaLabel}>
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            ref={(element) => {
              if (element) refs.current.set(item.id, element);
              else refs.current.delete(item.id);
            }}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${item.id}`}
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel-${item.id}`}
            tabIndex={selected ? 0 : -1}
            className={`tab${selected ? " is-selected" : ""}`}
            onClick={() => onChange(item.id)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") {
                event.preventDefault();
                move(1);
              } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                move(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                onChange(items[0]?.id ?? value);
                refs.current.get(items[0]?.id ?? "")?.focus();
              } else if (event.key === "End") {
                event.preventDefault();
                const last = items[items.length - 1];
                if (last) {
                  onChange(last.id);
                  refs.current.get(last.id)?.focus();
                }
              }
            }}
          >
            {item.label}
            {item.badge !== undefined && item.badge > 0 ? (
              <span className="tab-badge">{item.badge}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({
  id,
  activeId,
  idPrefix,
  children,
}: {
  id: string;
  activeId: string;
  idPrefix: string;
  children: ReactNode;
}) {
  return (
    <div
      className="tab-panel"
      role="tabpanel"
      id={`${idPrefix}-panel-${id}`}
      aria-labelledby={`${idPrefix}-tab-${id}`}
      hidden={id !== activeId}
    >
      {children}
    </div>
  );
}

export function CopyButton({
  value,
  label = "Copy",
}: {
  value: string;
  label?: string;
}) {
  const [result, setResult] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (result === "idle") return;
    const timer = window.setTimeout(() => setResult("idle"), 1600);
    return () => window.clearTimeout(timer);
  }, [result]);
  const copy = useCallback(() => {
    if (!navigator.clipboard) {
      setResult("failed");
      return;
    }
    navigator.clipboard.writeText(value).then(
      () => setResult("copied"),
      () => setResult("failed"),
    );
  }, [value]);
  return (
    <button
      type="button"
      className="button icon-button"
      onClick={copy}
      title={label}
      aria-label={label}
    >
      <Icon name={result === "copied" ? "check" : "copy"} size={14} />
      <span className="sr-only" aria-live="polite">
        {result === "copied"
          ? "Copied"
          : result === "failed"
            ? "Copy failed"
            : label}
      </span>
    </button>
  );
}

function ProjectionValue({
  value,
  depth,
  maxDepth,
}: {
  value: unknown;
  depth: number;
  maxDepth: number;
}): ReactNode {
  if (value === null) return <span className="projection-null">null</span>;
  if (value === undefined) {
    return <span className="projection-null">undefined</span>;
  }
  if (typeof value === "string") {
    if (value.length > 4000) {
      return (
        <span className="projection-string">
          {value.slice(0, 4000)}…{" "}
          <span className="projection-more">truncated</span>
        </span>
      );
    }
    return <span className="projection-string">{value}</span>;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return <span className="projection-scalar">{String(value)}</span>;
  }
  if (depth >= maxDepth) {
    return <span className="projection-more">…</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="projection-null">[]</span>;
    return (
      <ul className="projection-list">
        {value.slice(0, 100).map((entry, index) => (
          <li key={index}>
            <ProjectionValue
              value={entry}
              depth={depth + 1}
              maxDepth={maxDepth}
            />
          </li>
        ))}
        {value.length > 100 ? (
          <li className="projection-more">{value.length - 100} more</li>
        ) : null}
      </ul>
    );
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0)
      return <span className="projection-null">{"{}"}</span>;
    return (
      <dl className="projection-object">
        {entries.slice(0, 60).map(([key, entry]) => (
          <div className="projection-row" key={key}>
            <dt>{key}</dt>
            <dd>
              {isSensitiveKey(key) ? (
                <span className="projection-redacted">redacted</span>
              ) : (
                <ProjectionValue
                  value={entry}
                  depth={depth + 1}
                  maxDepth={maxDepth}
                />
              )}
            </dd>
          </div>
        ))}
        {entries.length > 60 ? (
          <div className="projection-more">{entries.length - 60} more keys</div>
        ) : null}
      </dl>
    );
  }
  return <span className="projection-null">unrenderable</span>;
}

export function Projection({
  value,
  maxDepth = 4,
}: {
  value: unknown;
  maxDepth?: number;
}) {
  return (
    <div className="projection">
      <ProjectionValue value={value} depth={0} maxDepth={maxDepth} />
    </div>
  );
}

export function KeyValue({
  label,
  children,
  mono = false,
  title,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
  title?: string;
}) {
  return (
    <div className="kv" title={title}>
      <dt>{label}</dt>
      <dd className={mono ? "mono" : undefined}>{children}</dd>
    </div>
  );
}
