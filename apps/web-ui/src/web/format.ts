export function shortId(id: string, size = 10): string {
  if (id.length <= size) return id;
  return `${id.slice(0, size - 1)}…`;
}

export function relativeTime(
  timestamp: number | undefined,
  now = Date.now(),
): string {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return "—";
  const delta = Math.max(0, now - timestamp);
  const seconds = Math.round(delta / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 14) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

export function absoluteTime(timestamp: number | undefined): string {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return "—";
  return new Date(timestamp).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function clockTime(timestamp: number | undefined): string {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return "—";
  return new Date(timestamp).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function durationBetween(
  start: number | undefined,
  end: number | undefined,
): string | undefined {
  if (start === undefined || end === undefined || end < start) return undefined;
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function count(n: number, singular: string, plural?: string): string {
  return `${n} ${n === 1 ? singular : (plural ?? `${singular}s`)}`;
}

export function percent(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 100);
}

export function titleCase(value: string): string {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * Names in the workflow screen are human labels, not persisted identifiers.
 * A provider agent may be addressed as `run-id:planner`; show `Planner`.
 */
export function humanizeIdentifier(value: string): string {
  const tail = value.includes(":")
    ? value.slice(value.lastIndexOf(":") + 1)
    : value;
  const words = tail.replace(/[_-]+/g, " ").trim();
  if (words === "") return value;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 1))}…`;
}

export function pluralize(
  n: number,
  singular: string,
  plural = `${singular}s`,
): string {
  return n === 1 ? singular : plural;
}
