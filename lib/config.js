// Configuration schema and normalization for dsh-subagent-model-rescue.
//
// The Loader reads `Config` from the plugin entry and validates the row's
// `config`; the Settings page renders the same schema, so a field added here
// becomes an editable control without any client-side code.

import z from "@deepseek-ai/schemastery";

const RouteSchema = z.object({
	provider: z.string().min(1).description("Provider route id, for example aifurryvg or model-router."),
	model: z.string().min(1).description("Exact model id advertised by that provider."),
	reasoningEffort: z.string().default("").description("Optional reasoning effort id; leave empty to use the adapter default."),
});

export const Config = z.object({
	enabled: z.boolean().default(true).description("Master switch. When off, the plugin registers its tools but performs no automatic repair or switching."),

	fallbackChain: z
		.array(RouteSchema)
		.default([])
		.description(
			"Ordered fallback list. A dead subagent route is replaced by the first entry that is currently available and differs from its current route. Empty list means: follow the root session's current model (see emptyChainPolicy).",
		),

	emptyChainPolicy: z
		.union([z.const("follow-root"), z.const("diagnose-only")])
		.default("follow-root")
		.description(
			"Behavior when fallbackChain is empty. follow-root = use the current root session's available route; diagnose-only = report only, never rewrite.",
		),

	autoSwitchOnFailure: z.boolean().default(true).description("Switch the model after a subagent route fails the configured number of times inside the failure window."),
	failureThreshold: z.number().min(1).max(50).default(5).description("Consecutive failed model requests before the route is switched. Default 5."),
	failureWindowMinutes: z.number().min(1).max(1440).default(30).description("Rolling window for counting failures. A success clears the counter; failures older than this window are discarded."),

	autoRepairOnSessionOpen: z.boolean().default(true).description("When a root session is opened/resumed, automatically repair every stored descendant subagent session whose route is dead."),
	repairOnStartup: z.boolean().default(true).description("Run one global repair sweep shortly after the plugin starts."),
	startupDelaySeconds: z.number().min(0).max(120).default(8).description("Delay before the startup sweep so provider discovery can settle."),

	scope: z
		.union([z.const("subagents"), z.const("all-sessions")])
		.default("subagents")
		.description("Which sessions the sweep may rewrite. subagents = only sessions created as subagents; all-sessions = any stored session with a dead recorded route."),
	repairRootSessions: z.boolean().default(true).description("Also rewrite root sessions (the session you chat in), independent of scope. On by default."),
	pinInheritedChildren: z.boolean().default(true).description("A subagent that never recorded its own selection inherits its parent's route. When that inherited route is dead, record an explicit selection on the child instead of leaving it broken."),
	forceSubagentRoute: z.boolean().default(false).description("A subagent that never recorded its own selection inherits its parent's route even when that route is fine. Enable this to pin every such child to the first usable entry of fallbackChain instead, so subagents never run on whatever expensive model the main session happens to be using."),
	repairSelectionPolicy: z.boolean().default(false).description("Also append a replacement subagent/model-selection-policy event when its allow-list names dead routes. Off by default; historical request headers are never touched."),

	maxRepairsPerRun: z.number().min(1).max(500).default(50).description("Upper bound on sessions rewritten by one sweep. Remaining candidates are reported as deferred."),
	maxScanSessions: z.number().min(1).max(5000).default(400).description("Hard ceiling on sessions one sweep may inspect. A profile with far more sessions is swept over several rounds instead of pinning the process for minutes. Unreached sessions are reported as deferred with capped:true."),
	planCacheSeconds: z.number().min(0).max(3600).default(30).description("How long a completed sweep result is reused. 0 disables the cache; a running sweep is always joined rather than duplicated (single-flight)."),
	dryRun: z.boolean().default(false).description("When on, every automatic path only reports what it would write. Manual repair calls also honor this switch."),

	auditLog: z.boolean().default(true).description("Append one JSON line per decision to the audit log."),
	auditPath: z.string().default("").description("Audit log path. Empty = ~/.dsh/logs/subagent-model-rescue/audit.jsonl"),

	capabilityTimeoutMs: z.number().min(500).max(30000).default(3000).description("Timeout for one provider/model capability probe. A timeout is treated as unknown and never triggers a rewrite."),
	cacheTtlSeconds: z.number().min(5).max(3600).default(60).description("How long a capability probe result is reused before the provider directory is asked again."),

	presetRescueEnabled: z.boolean().default(true).description("Independent switch for the agent-preset rescue pipeline."),
	presetTarget: z.string().default("").description("Fallback preset id written into sessions whose recorded preset is gone. Empty = ask the operator; nothing is repaired."),
	presetRepairRoots: z.boolean().default(true).description("Also repair main (root) sessions, not just subagents."),
	presetFallback: z.string().default("").description("Alias of presetTarget kept for older configs; presetTarget wins when both are set."),
	rescueEnabled: z.boolean().default(true).description("Independent switch for the model-rescue pipeline (auto repair + failure switching)."),
	cleanupEnabled: z.boolean().default(true).description("Independent switch for the cleanup tools (close / archive / delete)."),
	capacityEnabled: z.boolean().default(true).description("Independent switch for reading and writing subagent.maxActiveSubagents."),
	allowClose: z.boolean().default(true).description("Allow subagent_close while cleanup is enabled."),
	allowArchive: z.boolean().default(true).description("Allow subagent_archive / subagent_unarchive while cleanup is enabled."),
	allowDelete: z.boolean().default(false).description("Allow subagent_delete (permanent). Off by default; requires confirm:true."),
	reuseEnabled: z.boolean().default(true).description("Independent switch for the reuse advisor."),
	reuseHint: z.boolean().default(true).description("Contribute a runtime-context reminder listing continuable subagents, so the model prefers send_message over spawning a fresh child."),
	reusePolicy: z
		.union([z.const("hint"), z.const("deny")])
		.default("hint")
		.description("hint = only remind; deny = also refuse subagent/subagent_fork while a reusable child exists, unless force_new:true is passed."),
	reuseMaxListed: z.number().min(1).max(20).default(6).description("How many reusable subagents the reminder lists."),
	reuseCacheSeconds: z.number().min(5).max(600).default(60).description("How long the reuse inventory stays valid; a stale inventory is hidden rather than shown wrong."),
}).volatile();

export { normalizeConfig } from "./normalize.js";
