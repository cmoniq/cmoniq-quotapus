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
  defaultQuotapusStateDir,
  loadConfig,
  parseConfig,
} from "./config.js"
export type { BatchRoomConfig, ConfigResult, QuotapusConfig, UpstreamConfig, WindowOrder } from "./config.js"
export {
  DEFAULT_FIT_SAFETY_FACTOR,
  firstMatchingPriorityIndex,
  matchesTaskSelector,
  parseTaskPriorityList,
  parseTaskSelector,
} from "./task-selector.js"
export type { ParseResult, SelectableTask, TaskSelector } from "./task-selector.js"
export {
  DEFAULT_BIND_HOST,
  MIN_API_TOKEN_LENGTH,
  isAuthorizedBearer,
  isLoopbackHost,
  resolveServerBind,
} from "./server-auth.js"
export type { ServerBindResult } from "./server-auth.js"
export {
  UNRESERVED_WINDOWS_FILENAME,
  addUnreservedWindow,
  parseCreateUnreservedWindow,
  readUnreservedWindows,
  removeUnreservedWindow,
  unreservedWindowsPath,
} from "./unreserved-store.js"
export type {
  AddWindowResult,
  CreateUnreservedWindowInput,
  UnreservedWindow,
} from "./unreserved-store.js"
export {
  ACTIVITY_LOOKBACK_MS,
  ACTIVITY_SUBDIR,
  activitySnapshotsDir,
  isValidMachineId,
  parseMachineActivitySnapshot,
  readAllMachineActivitySnapshots,
  readGlobalSubscriptionActivity,
  readMachineActivitySnapshot,
  toUtcHourIso,
  writeMachineActivitySnapshot,
} from "./activity-store.js"
export type { GlobalSubscriptionActivity, MachineActivitySnapshot } from "./activity-store.js"
export {
  collectLocalActiveHours,
  defaultLocalClaudeProjectsPath,
  defaultLocalOpenCodeDatabasePath,
} from "./local-activity.js"
export { createScheduleRouteHandler } from "./schedule-routes.js"
export type { ScheduleRoutesOptions } from "./schedule-routes.js"
export {
  REMOTE_ENV_FILENAME,
  REMOTE_REQUEST_TIMEOUT_MS,
  buildQuotapusHeaders,
  readRemoteEnvConfig,
  requestQuotapusJson,
  resolveRemoteTarget,
} from "./remote-client.js"
export type { RemoteEnvConfig, RemoteJsonReply, RemoteTargetResult } from "./remote-client.js"
export {
  DEFAULT_EXTENSION_PACKAGE,
  LEGACY_EXTENSION_PACKAGE,
  loadQuotapusExtension,
} from "./extension.js"
export type {
  QuotapusExtension,
  QuotapusExtensionContext,
  QuotapusExtensionFactory,
  QuotapusExtensionLoadOptions,
} from "./extension.js"
export { createSecretReader, SecretError } from "./secrets.js"
export type { SecretReader } from "./secrets.js"
export { callProvider } from "./upstream.js"
export type { UpstreamCall, UpstreamErrorKind, UpstreamFailure, UpstreamOk, UpstreamResult } from "./upstream.js"
export { closeLogger, createQuotapusLogger, getLogger, setLogger, startLogger } from "./logger.js"
export { reportError, reportNote, reportRefusal, reportWarning } from "./output.js"
export {
  DEFAULT_QUOTA_HISTORY_LIMIT,
  MAX_QUOTA_HISTORY_LIMIT,
  QUOTA_HISTORY_HEARTBEAT_MS,
  QUOTA_HISTORY_SUBDIR,
  QUOTA_SNAPSHOTS_SUBDIR,
  defaultSubscriptionLabel,
  isValidSubscriptionId,
  parseReportedQuotaSnapshot,
  quotaHistoryDir,
  quotaSnapshotsDir,
  readAllQuotaSnapshots,
  readQuotaHistory,
  readQuotaHistoryForAnalytics,
  readQuotaSnapshot,
  recordQuotaSnapshot,
} from "./quota-store.js"
export type {
  QuotaHistoryEntry,
  QuotaHistoryQuery,
  QuotaSnapshotInput,
  RecordQuotaResult,
  ReportedQuotaWindow,
  StoredQuotaSnapshot,
} from "./quota-store.js"
export { DEFAULT_REPORTED_QUOTA_MAX_AGE_MS, evaluateQuotaSnapshot } from "./quota-evaluate.js"
export {
  DEFAULT_COLLECTOR_TIMEOUT_MS,
  collectAgyQuota,
  collectCodexQuota,
  formatClaudeStatusLine,
  parseAgyUsageOutput,
  parseClaudeStatusLineInput,
  parseCodexRateLimitsResult,
} from "./quota-collectors.js"
export type { ClaudeStatusLineParseResult } from "./quota-collectors.js"
export { handleQuotaRoute } from "./quota-routes.js"
export type { QuotaRouteOptions } from "./quota-routes.js"
export { CLI_QUOTA_PROVIDERS, QUOTAPUS_SYNC_QUOTA_LEVEL, runSyncQuotaCommand } from "./sync-quota-command.js"
export {
  QUOTAPUS_SYNC_QUOTA_INSTALL_LEVEL,
  QUOTAPUS_SYNC_QUOTA_UNINSTALL_LEVEL,
  runSyncQuotaInstallCommand,
  runSyncQuotaUninstallCommand,
} from "./sync-quota-install-cli.js"
export {
  DEFAULT_SYNC_INTERVAL_MINUTES,
  LAUNCHD_SYNC_LABEL,
  MAX_SYNC_INTERVAL_MINUTES,
  MIN_SYNC_INTERVAL_MINUTES,
  QUOTAPUS_CLAUDE_STATUSLINE_COMMAND,
  SYSTEMD_SYNC_UNIT_NAME,
  SYSTEMD_TIMER_ON_ACTIVE_MINUTES,
  SYSTEMD_TIMER_ON_BOOT_MINUTES,
  claudeSettingsPath,
  defaultRemoteEnvPath,
  detectConfiguredRemoteUrl,
  detectQuotaCollectorBinaries,
  inspectSyncQuotaSetup,
  inspectSystemdSyncTimer,
  isExecutableAvailable,
  installSyncQuotaSchedule,
  readClaudeStatusLineState,
  renderLaunchdSyncPlist,
  renderSystemdSyncService,
  renderSystemdSyncTimer,
  runScheduleCommand,
  uninstallSyncQuotaSchedule,
} from "./sync-quota-install.js"
export type {
  ConfiguredRemoteGateway,
  DetectedCollectorBinary,
  InstallSyncQuotaOptions,
  ScheduleCommandResult,
  ScheduleCommandRunner,
  SyncQuotaInstallOutcome,
  SyncQuotaInstallResult,
  SyncQuotaSetupInspection,
  SyncQuotaUninstallResult,
  SystemdTimerState,
} from "./sync-quota-install.js"
export {
  QUOTA_FRESHNESS_MAX_AGE_MS,
  checkQuotaFreshnessDoctor,
  checkRizzstructionsDoctor,
} from "./doctor-freshness.js"
export {
  isValidFiveHourMaxKey,
  resolveFiveHourMax,
  resolveFiveHourMaxFromMap,
  validateFiveHourMaxMap,
  validateFiveHourMaxValue,
} from "./five-hour-max.js"
export type { FiveHourMaxValidationResult } from "./five-hour-max.js"
export {
  createClaudeStreamJsonAccumulator,
  parseClaudeStreamJsonInput,
  streamClaudeStreamJson,
} from "./claude-stream-parser.js"
export type { ClaudeStreamJsonAccumulator } from "./claude-stream-parser.js"
export {
  DRAIN_LATCHES_FILENAME,
  drainLatchesPath,
  findMatchingDrainLatch,
  readActiveDrainLatches,
  syncDrainLatches,
} from "./advise-drain-latch.js"
export type { DrainLatchEntry } from "./advise-drain-latch.js"
export {
  MAX_STATUSLINE_STDIN_BYTES,
  MAX_STREAM_JSON_STDIN_BYTES,
} from "./sync-quota-claude.js"
export {
  DEFAULT_MAX_LEASE_TTL_SECONDS,
  DEFAULT_MIN_LEASE_TTL_SECONDS,
  PROVIDER_LEASES_FILENAME,
  acquireProviderLease,
  providerLeasesPath,
  readActiveProviderLease,
  readActiveProviderLeases,
  releaseProviderLease,
  renewProviderLease,
  validateProviderLeaseBounds,
} from "./provider-lease-store.js"
export type {
  AcquireProviderLeaseResult,
  GrantedProviderLease,
  ProviderLeaseBounds,
  PublicProviderLease,
  ReleaseProviderLeaseResult,
  RenewProviderLeaseResult,
} from "./provider-lease-store.js"
export { answerProviderLeaseRoute } from "./provider-lease-route.js"
export type { ProviderLeaseRouteOptions } from "./provider-lease-route.js"
export {
  ADVISE_STRATEGY,
  HOURS_PER_DAY,
  HOURS_PER_FIVE_HOUR_WINDOW,
  HOURS_PER_WEEK,
  MIN_PRESSURE_HOURS,
  NON_CODING_POOLS,
  adviseSubscriptions,
  computeDrainAdvice,
  periodHoursOfWindow,
} from "./advise.js"
export {
  BURN_CONFIDENCE_HIGH_HOURS,
  BURN_CONFIDENCE_MEDIUM_HOURS,
  EARLY_REFILL_CONFIRMATION_COUNT,
  EARLY_REFILL_CONFIRMATION_WINDOW_MS,
  MAX_MIN_BURN_OBSERVED_HOURS,
  MIN_BURN_SAMPLES,
  OVERBURN_PACE_THRESHOLD,
  PACE_ADJUSTMENT_MAX_WEIGHT,
  QUOTA_ANALYTICS_LOOKBACK_DAYS,
  QUOTA_ANALYTICS_MAX_ENTRIES,
  REFILL_BOUNDARY_JUMP,
  RESET_BOUNDARY_JITTER_MS,
  UNDERBURN_PACE_THRESHOLD,
  analyzeQuotaHistory,
  computePaceAdjustedPressure,
  indexWeeklyBurnAnalytics,
  minBurnObservedHoursForWindow,
  toAdviceBurnSummary,
} from "./quota-analytics.js"
export type { QuotaHistorySummary, QuotaPoolAnalytics } from "./quota-analytics.js"
export { isWindowResetBoundary, stepQuotaWindowRule } from "./quota-window-rule.js"
export type {
  QuotaWindowReading,
  QuotaWindowRuleState,
  QuotaWindowRuleStep,
} from "./quota-window-rule.js"
export { formatBurnAdviceClause, renderLimitsHistorySummary } from "./quota-analytics-report.js"
export type {
  AdviceAnswer,
  AdviceBurnSummary,
  AdviceCandidate,
  AdviceDrainSummary,
  AdviceExclusion,
  AdviceExclusionKind,
  AdviceWindowSummary,
  AdviseOptions,
} from "./advise.js"
export type { QuotaBurnConfidence, QuotaPaceStatus } from "./advise-types.js"
export {
  DEFAULT_COMPACT_ADVICE_LIMIT,
  formatDurationUntil,
  renderAdvice,
  renderAdviceSummary,
} from "./advise-report.js"
export {
  ADVISE_DISMISSALS_FILENAME,
  DEFAULT_DISMISS_HOURS,
  DISMISS_ALL_TARGET,
  MAX_DISMISS_HOURS,
  MIN_DISMISS_HOURS,
  addAdviceDismissal,
  adviseDismissalsPath,
  clearAdviceDismissals,
  isCandidateDismissed,
  parseDismissDurationHours,
  readActiveDismissals,
} from "./advise-dismiss-store.js"
export type {
  AddAdviceDismissalInput,
  AddAdviceDismissalResult,
  AdviceDismissal,
} from "./advise-dismiss-store.js"
export {
  QUOTA_ADVICE_KNOWN_SUBSCRIPTIONS,
  QUOTA_ADVICE_MAX_AGE_MS,
  QUOTA_ADVICE_MIN_URGENCY_RATIO,
  QUOTA_ADVICE_PROGRAM_SUBSCRIPTION_MAP,
  QUOTA_ADVICE_RULE_ID,
  buildQuotaAdviceFacts,
  evaluateQuotaSwitchNudge,
  hasExpiredAdviceReset,
  inferSubscriptionFromModel,
  isAdviceCandidateDismissed,
  isQuotaAdviceOwnerDisabled,
  isValidQuotaAdviceCandidate,
  matchingAdviceDismissalKind,
  meetsQuotaUrgencySwitchMargin,
  quotaAdviceDismissCommand,
  renderQuotaAdviceInstruction,
  resolveActiveSubscription,
  topAdviceTargetKey,
} from "./quota-advice-policy.js"
export type {
  QuotaAdviceCandidate,
  QuotaAdviceContributionFacts,
  QuotaAdviceDismissal,
  QuotaAdviceInstructionForms,
  QuotaAdviceSessionState,
  QuotaAdviceSnapshot,
  QuotaSwitchNudge,
} from "./quota-advice-policy.js"
export {
  QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION,
  QUOTA_ADVICE_CONTRIBUTION_ID,
  QUOTA_ADVICE_CONTRIBUTION_REF,
  buildQuotaAdviceContributionRequest,
  computeQuotaAdviceExpiresAt,
  evaluateMachineQuotaAdvice,
} from "./quota-advice-contribution.js"
export type {
  ActiveQuotaAdviceContributionEnvelope,
  EvaluateMachineQuotaAdviceOptions,
  MachineQuotaAdviceDecision,
  QuotaAdviceContributionContentRef,
  QuotaAdviceContributionMatch,
  QuotaAdviceContributionRequest,
  QuotaAdviceSuppressionReason,
  WithdrawQuotaAdviceContributionEnvelope,
} from "./quota-advice-contribution.js"
export {
  QUOTA_ADVICE_CONTRIBUTION_STATE_FILENAME,
  QUOTA_ADVICE_NAMESPACE,
  RIZZSTRUCTIONS_PUBLISH_TIMEOUT_MS,
  publishQuotaAdviceToRizzstructions,
  readBundledQuotaAdviceContributionRef,
  resolveNextContributionRevision,
  rizzstructionsServiceInfo,
  rizzstructionsServiceUrl,
} from "./rizzstructions-publish.js"
export type {
  PublishQuotaAdviceOptions,
  QuotaAdviceContributionRevisionState,
  RizzstructionsServiceInfo,
} from "./rizzstructions-publish.js"
export { answerAdviseDismissRoute, answerAdviseRoute, computeCurrentAdvice } from "./advise-route.js"
export { QUOTAPUS_ADVISE_LEVEL, runAdviseCommand } from "./advise-command.js"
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
