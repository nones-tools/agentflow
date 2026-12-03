import pkg from "../package.json";

/** Package version, kept in lockstep with the rest of the AgentFlow suite. */
export const UI_VERSION: string =
  typeof pkg.version === "string" ? pkg.version : "0.0.0";
