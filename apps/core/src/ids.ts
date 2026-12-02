const PREFIXES = {
  run: "run",
  wave: "wave",
  agent: "agent",
  turn: "turn",
  message: "msg",
  op: "op",
  drain: "drain",
  attempt: "attempt",
} as const;

export type IdKind = keyof typeof PREFIXES;

/** Generates a stable, readable ID such as `run_1f3...`. */
export function newId(kind: IdKind): string {
  return `${PREFIXES[kind]}_${crypto.randomUUID().replaceAll("-", "")}`;
}
