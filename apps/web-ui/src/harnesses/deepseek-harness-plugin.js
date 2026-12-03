/**
 * Native-JavaScript Cordis plugin for the AgentFlow read-only UI.
 *
 * This file is the host entry used by `@nones/agentflow-ui/deepseek-harness/plugin`.
 * It is intentionally self-contained: no relative imports, no Bun globals and no
 * profile or credential access. The TypeScript wrapper reuses this implementation
 * for the Bun Web UI module.
 */

export const DEEPSEEK_HARNESS_PLUGIN_NAME = "agentflow-ui-readonly";
export const DEEPSEEK_HARNESS_TOOL_NAME = "agentflow_ui";

export const DEEPSEEK_HARNESS_TOOL_OPERATIONS = [
  "bootstrap",
  "runs",
  "run",
  "activity",
  "history",
  "board",
  "board_issue",
  "tasks",
  "module",
];

const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_STRING_LENGTH = 4_096;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@+#-]{0,199}$/;
const ALLOWED_FIELDS = new Set([
  "operation",
  "runId",
  "agentId",
  "issueId",
  "moduleId",
  "agent",
  "limit",
  "after",
  "step",
  "level",
  "errors",
]);
const TOKEN_PATTERNS = [
  [/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[redacted]"],
  [
    /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd)\s*[=:]\s*)[^\s,;]+/gi,
    "$1[redacted]",
  ],
  [/\b(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{10,}\b/g, "[redacted]"],
];

const TOOL_DESCRIPTION = [
  "Read the local AgentFlow operations console through its fixed read-only API.",
  "Use bootstrap and runs to discover work, run/activity/history for one run,",
  "board/board_issue for the linked tracker, and tasks for run-scoped work.",
  "The tool never starts, stops, appends to, or configures an AgentFlow run.",
].join(" ");

/**
 * Build the documented Cordis tool plugin. The tool accepts a fixed operation
 * enum and bounded identifiers, then calls the read-only AgentFlow UI origin
 * captured here. No URL, path, method or command comes from the model.
 * @param {{ url?: string, fetch?: typeof fetch }} [options]
 */
export function createDeepSeekHarnessCordisPlugin(options = {}) {
  return {
    name: DEEPSEEK_HARNESS_PLUGIN_NAME,
    inject: ["tools"],
    apply(ctx, config = {}) {
      applyPlugin(ctx, config, options);
    },
  };
}

function applyPlugin(ctx, config, options) {
  if (
    !ctx ||
    typeof ctx !== "object" ||
    typeof ctx.effect !== "function" ||
    typeof ctx.tools?.register !== "function"
  ) {
    throw new Error(
      "agentflow-ui plugin requires a Cordis context with tools and effect",
    );
  }
  const baseUrl = normalizeBaseUrl(options.url ?? config.url);
  const fetchImpl = options.fetch ?? config.fetch ?? fetch;
  const tool = createTool(baseUrl, fetchImpl);
  ctx.effect(() => ctx.tools.register(tool));
}

/** Named exports for the Cordis function-plugin shape. */
export const name = DEEPSEEK_HARNESS_PLUGIN_NAME;
export const inject = ["tools"];
export function apply(ctx, config = {}) {
  applyPlugin(ctx, config, {});
}

export const deepSeekHarnessCordisPlugin = {
  name,
  inject,
  apply,
};

export default deepSeekHarnessCordisPlugin;

function createTool(baseUrl, fetchImpl) {
  return {
    name: DEEPSEEK_HARNESS_TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          description: `One of: ${DEEPSEEK_HARNESS_TOOL_OPERATIONS.join(", ")}.`,
        },
        runId: { type: "string", description: "AgentFlow run id." },
        agentId: { type: "string", description: "Agent id within a run." },
        issueId: { type: "string", description: "Linked board issue id." },
        moduleId: { type: "string", description: "Enabled UI module id." },
        agent: { type: "string", description: "Optional agent filter." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Bounded page size.",
        },
        after: { type: "string", description: "Opaque activity cursor." },
        step: {
          type: "string",
          description: "Optional activity step filter.",
        },
        level: {
          type: "string",
          description: "Optional activity level filter.",
        },
        errors: {
          type: "boolean",
          description: "Return only activity errors.",
        },
      },
      required: ["operation"],
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render(_args, value) {
        return [{ type: "text", text: JSON.stringify(value, null, 2) }];
      },
    },
    async execute(args, exec) {
      const parsed = parseToolArgs(args);
      const request = requestFor(baseUrl, parsed);
      const response = await fetchImpl(request, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: exec.signal,
        redirect: "error",
      });
      if (!response.ok) {
        throw new Error(
          `AgentFlow UI request failed with HTTP ${response.status}`,
        );
      }
      const body = await response.text();
      if (textBytes(body) > MAX_RESPONSE_BYTES) {
        throw new Error("AgentFlow UI response exceeded the adapter limit");
      }
      let envelope;
      try {
        envelope = JSON.parse(body);
      } catch {
        throw new Error("AgentFlow UI returned invalid JSON");
      }
      if (!isRecord(envelope) || typeof envelope.ok !== "boolean") {
        throw new Error("AgentFlow UI returned an unexpected response");
      }
      if (!envelope.ok) {
        throw new Error(`AgentFlow UI: ${redactError(envelope.error)}`);
      }
      return {
        operation: parsed.operation,
        data: envelope.data ?? null,
      };
    },
  };
}

function parseToolArgs(value) {
  if (!isRecord(value)) throw new Error("agentflow_ui requires an object");
  for (const key of Object.keys(value)) {
    if (!ALLOWED_FIELDS.has(key)) {
      throw new Error(`agentflow_ui does not accept ${JSON.stringify(key)}`);
    }
  }
  const operation = value.operation;
  if (
    typeof operation !== "string" ||
    !DEEPSEEK_HARNESS_TOOL_OPERATIONS.includes(operation)
  ) {
    throw new Error("agentflow_ui received an unknown operation");
  }
  const parsed = { operation };
  assignString(parsed, "runId", value.runId);
  assignString(parsed, "agentId", value.agentId);
  assignString(parsed, "issueId", value.issueId);
  assignString(parsed, "moduleId", value.moduleId);
  assignString(parsed, "agent", value.agent);
  assignString(parsed, "after", value.after);
  assignString(parsed, "step", value.step);
  assignString(parsed, "level", value.level);
  if (value.limit !== undefined) {
    if (
      typeof value.limit !== "number" ||
      !Number.isSafeInteger(value.limit) ||
      value.limit < 1 ||
      value.limit > 500
    ) {
      throw new Error("agentflow_ui limit must be an integer from 1 to 500");
    }
    parsed.limit = value.limit;
  }
  if (value.errors !== undefined) {
    if (typeof value.errors !== "boolean") {
      throw new Error("agentflow_ui errors must be a boolean");
    }
    parsed.errors = value.errors;
  }
  return parsed;
}

function assignString(target, key, value) {
  if (value === undefined) return;
  if (
    typeof value !== "string" ||
    value.length > MAX_STRING_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error(`agentflow_ui ${key} must be a bounded string`);
  }
  target[key] = value;
}

function requestFor(baseUrl, args) {
  const query = new URLSearchParams();
  let path;
  switch (args.operation) {
    case "bootstrap":
      path = "/api/bootstrap";
      break;
    case "runs":
      path = "/api/runs";
      setLimit(query, args.limit, 200);
      break;
    case "run":
      path = `/api/runs/${encodeURIComponent(requireId(args.runId, "runId"))}`;
      setLimit(query, args.limit, 500);
      break;
    case "activity": {
      path = `/api/runs/${encodeURIComponent(requireId(args.runId, "runId"))}/activity`;
      setLimit(query, args.limit, 500);
      setIf(query, "after", args.after);
      setIf(query, "agent", args.agent);
      setIf(query, "step", args.step);
      setIf(query, "level", args.level);
      if (args.errors === true) query.set("errors", "1");
      break;
    }
    case "history": {
      path = `/api/runs/${encodeURIComponent(requireId(args.runId, "runId"))}/agents/${encodeURIComponent(requireId(args.agentId, "agentId"))}/history`;
      setLimit(query, args.limit, 500);
      setIf(query, "after", historyCursor(args.after));
      break;
    }
    case "board":
      path = "/api/board";
      break;
    case "board_issue":
      path = `/api/board/${encodeURIComponent(requireId(args.issueId, "issueId"))}`;
      break;
    case "tasks":
      path = `/api/runs/${encodeURIComponent(requireId(args.runId, "runId"))}/tasks`;
      setLimit(query, args.limit, 200);
      setIf(query, "agent", args.agent);
      break;
    case "module":
      path = `/api/modules/${encodeURIComponent(requireId(args.moduleId, "moduleId"))}`;
      break;
  }
  const url = new URL(path, baseUrl);
  if (url.origin !== new URL(baseUrl).origin) {
    throw new Error("agentflow_ui path left the configured UI origin");
  }
  url.search = query.toString();
  return url.toString();
}

function requireId(value, field) {
  if (value === undefined || !ID_PATTERN.test(value)) {
    throw new Error(`agentflow_ui ${field} is required and must be a safe id`);
  }
  return value;
}

function historyCursor(value) {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(
      "agentflow_ui history after must be a non-negative integer",
    );
  }
  return value;
}

function setLimit(query, value, max) {
  if (value === undefined) return;
  if (value > max) {
    throw new Error(`agentflow_ui limit must not exceed ${max} here`);
  }
  query.set("limit", String(value));
}

function setIf(query, key, value) {
  if (value !== undefined) query.set(key, value);
}

function normalizeBaseUrl(value) {
  if (value === undefined) {
    throw new Error(
      "agentflow-ui plugin requires config.url with the loopback UI origin",
    );
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("agentflow-ui plugin config.url is not a valid URL");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    url.protocol !== "http:" ||
    !LOOPBACK_HOSTS.has(hostname) ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "agentflow-ui plugin config.url must be a plain loopback HTTP origin",
    );
  }
  return url.origin;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textBytes(value) {
  return new TextEncoder().encode(value).byteLength;
}

/** One-line, bounded, token-redacted error text. */
export function redactError(error) {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : typeof error === "string"
        ? error
        : "request failed";
  let text = raw.replace(/\s+/g, " ").trim();
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  if (text === "") return "request failed";
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}
