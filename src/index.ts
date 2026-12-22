/**
 * The public surface of quotapus Free Core.
 *
 * Tools talk to quotapus over HTTP and take no runtime dependency on it. These exports
 * support tests, inspection tools, and optional extensions such as quotapus Pro.
 */

export {
  asksForUsage,
  findLevel,
  levelUsage,
  resolveLevel,
  unknownFlagOf,
} from "./cli-levels.js"
export type { LevelNode, ResolvedLevel } from "./cli-levels.js"
export { asOneLine, unknownWordRefusal } from "./cli-refusals.js"
export {
  ConfigHolder,
  DEFAULT_CONFIG_PATH,
  DEFAULT_TIMEOUT_SECONDS,
  DEFAULT_WINDOW_ORDER,
  RELOAD_DEBOUNCE_MS,
  WINDOW_ORDERS,
  loadConfig,
  parseConfig,
} from "./config.js"
export type { BatchRoomConfig, ConfigResult, QuotapusConfig, UpstreamConfig, WindowOrder } from "./config.js"
export {
  DEFAULT_EXTENSION_PACKAGE,
  loadQuotapusExtension,
} from "./extension.js"
export type {
  QuotapusExtension,
  QuotapusExtensionContext,
  QuotapusExtensionFactory,
} from "./extension.js"
export { createSecretReader, SecretError } from "./secrets.js"
export type { SecretReader } from "./secrets.js"
export { callProvider } from "./upstream.js"
export type { UpstreamCall, UpstreamErrorKind, UpstreamFailure, UpstreamOk, UpstreamResult } from "./upstream.js"
export { closeLogger, createQuotapusLogger, getLogger, setLogger, startLogger } from "./logger.js"
export { reportError, reportNote, reportRefusal, reportWarning } from "./output.js"
export { readLimits } from "./limits.js"
export type {
  LimitsAnswer,
  LimitsDependencies,
  LimitsState,
  LimitsSubscription,
  LimitsWindow,
} from "./limits.js"
export { readTokenPlan } from "./token-plan.js"
export type { PlanResult, PlanWindow } from "./token-plan.js"
export { QUOTAPUS_PACKAGE, QUOTAPUS_TOOL, recordServedModels, unregisterQuotapus } from "./registry.js"
export { defaultQuotapusConfigPath, runDoctor, runInit, runLifecycleCommand, runUpdate } from "./lifecycle-commands.js"
export type { DoctorCheck, DoctorResult, InitOptions, InitOutcome, InitResult, UpdateOptions, UpdateOutcome, UpdateResult } from "./lifecycle-commands.js"
export { QuotapusServer } from "./server.js"
export type { ServerDependencies } from "./server.js"
export { renderUninstall, runUninstall, uninstallCommand } from "./uninstall-command.js"
export type { UninstallOptions, UninstallResult } from "./uninstall-command.js"
export { readPackageVersion, VERSION } from "./version.js"
