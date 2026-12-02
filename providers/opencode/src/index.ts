export { createOpenCodeAdapter, OpenCodeAdapter } from "./adapter";
export {
  bindHistoryCapability,
  createProviderHistoryCapability,
  historyDisabled,
  historyIntakeEnabled,
  historyProfile,
  toHistoryPage,
  toHistoryRecord,
} from "./provider-history";
export type {
  ProfileHistoryBindingOptions,
  ProviderHistoryCapability,
  ProviderHistoryPage,
  ProviderHistoryPart,
  ProviderHistoryRecord,
  ProviderHistorySource,
} from "./provider-history";
export {
  OpenCodeAmbiguousAdmissionError,
  OpenCodeConfigError,
  OpenCodeError,
  OpenCodeHttpError,
  OpenCodeRateLimitError,
  OpenCodeTimeoutError,
  OpenCodeTransportError,
} from "./errors";
export { SseParser, type SseMessage } from "./sse";
export type {
  ActiveModel,
  AgentSpec,
  AuthReference,
  AuthReferenceObject,
  CancelRequest,
  ModelRef,
  OpenCodeAdapterOptions,
  OpenCodeProfileSettings,
  OpenCodeTimeouts,
  Profile,
  ProviderAdapter,
  ProviderEvent,
  RateLimitInfo,
  SendRequest,
  SessionConfiguration,
  SessionPermission,
  TurnRequest,
  TurnResult,
  TurnStatus,
} from "./types";
