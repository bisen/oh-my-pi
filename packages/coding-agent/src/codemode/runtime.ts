/**
 * The QuickJS sandbox behind the `codemode` tool.
 *
 * Scripts run in `@earendil-works/pi-codemode` (`CodemodeSandbox`): one worker thread and one
 * fresh QuickJS VM per execution, with no fs, network, `Bun`, `process`, `require` or timers —
 * the only capability is calling the tools injected here. Each nested tool call crosses back to
 * the host as JSON and runs through the same `callSessionTool` path as an `eval` cell: argument
 * validation, the approval wrapper, extension `tool_call` hooks, ACP permission, and todo
 * persistence all apply exactly as for a direct call. Only the script's output reaches the model.
 */
import { Worker } from "node:worker_threads";
import { type ImageContent, type TextContent, toolWireSchema } from "@oh-my-pi/pi-ai";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { isRecord, logger, spillUrl, workerHostEntry } from "@oh-my-pi/pi-utils";
import {
	CodemodeSandboxBase,
	type CodemodeError,
	type CodemodeOutputItem,
	type CodemodeResult,
	type CodemodeTool,
	comparableName,
	findToolNamed,
	loadQuickJSWasm,
	parseCodemodeSource,
	pendingNamespaceOf,
} from "@earendil-works/pi-codemode";
import type { HostToWorkerMessage, VmStartData } from "@earendil-works/pi-codemode/portable";
import { CODEMODE_WORKER_ARG } from "../cli/worker-selectors";
import {
	CODEMODE_DESCRIPTION,
	codemodeSection,
	type DiscoveryCatalog,
	type DiscoveryNamespace,
	type DiscoveryTool,
	discover,
	DISCOVERY_GLOBALS,
	namedNamespaces,
} from "@earendil-works/pi-codemode/discovery";
import { renderToolSample } from "@earendil-works/pi-codemode/declarations";
import { callSessionTool } from "../eval/js/tool-bridge";
import { groupMCPNamespaces } from "../mcp/eval-namespaces";
import { buildMCPServerTrees, mcpToolRoute } from "../mcp/namespaces";
import { cfgMcpNamespaceThreshold } from "../mcp/settings";
import { createMCPToolName } from "../mcp/tool-bridge";
import { mcpToolNameParts } from "../mcp/tool-names";
import { truncateMiddle } from "../tools/streaming-output";
import type { ToolSession } from "../tools";
import { formatTimeoutClampNotice } from "../tools/details/bash";
import type { OutputMeta } from "../tools/output-meta-format";
import { cfgToolsCodemodeMaxToolCalls, cfgToolsMaxTimeout } from "../tools/settings";
import { clampTimeout } from "../tools/tool-timeouts";
import { embeddedQuickJSWasmPath } from "./embedded-wasm";

/** Name the model calls the tool by. */
export const CODEMODE_TOOL_NAME = "codemode";

/** Custom entry type holding one script's `store()` writes; each branch sees its own values. */
export const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";

/** Heap limit for one VM. A runaway script fails with `InternalError: out of memory` instead of taking the session down. */
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

/** Shared across sessions: one script per slot; a cancelled worker still exiting holds its slot. */
const DEFAULT_MAX_CODEMODE_WORKERS = 2;
const CODEMODE_WORKER_WAIT_MS = 60_000;
let activeCodemodeWorkers = 0;
const codemodeWorkerWaiters: (() => void)[] = [];

function admitCodemodeWorkers(): void {
	while (codemodeWorkerWaiters.length > 0 && activeCodemodeWorkers < maxCodemodeWorkers()) {
		activeCodemodeWorkers++;
		codemodeWorkerWaiters.shift()?.();
	}
}

function maxCodemodeWorkers(): number {
	const value = Number(process.env.PI_CODEMODE_MAX_WORKERS);
	return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_CODEMODE_WORKERS;
}

function releaseCodemodeWorker(): void {
	activeCodemodeWorkers--;
	admitCodemodeWorkers();
}

/** Reserve one worker slot, waiting in arrival order while all are taken. */
function reserveCodemodeWorker(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<"reserved" | "aborted" | "timeout"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	const { promise, resolve } = Promise.withResolvers<"reserved" | "aborted" | "timeout">();
	const settle = (outcome: "reserved" | "aborted" | "timeout") => {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		const index = codemodeWorkerWaiters.indexOf(grant);
		if (index >= 0) codemodeWorkerWaiters.splice(index, 1);
		resolve(outcome);
	};
	const grant = () => settle("reserved");
	const onAbort = () => settle("aborted");
	const timer = setTimeout(() => settle("timeout"), timeoutMs);
	codemodeWorkerWaiters.push(grant);
	signal?.addEventListener("abort", onAbort, { once: true });
	admitCodemodeWorkers();
	return promise;
}

/** A script's `store()` writes as persisted on the branch. */
export interface CodemodeStoreEntryData {
	set: Record<string, unknown>;
	delete: string[];
}

function isStoreEntryData(data: unknown): data is CodemodeStoreEntryData {
	return (
		isRecord(data) &&
		isRecord(data.set) &&
		Array.isArray(data.delete) &&
		data.delete.every(key => typeof key === "string")
	);
}

/** Values of `load()`: the `codemode-store` entries on the branch, applied from the root. */
export function readCodemodeStore(
	branch: readonly { type: string; customType?: string; data?: unknown }[],
): Record<string, unknown> {
	const store = new Map<string, unknown>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== CODEMODE_STORE_ENTRY_TYPE || !isStoreEntryData(entry.data)) {
			continue;
		}
		for (const key of entry.data.delete) store.delete(key);
		for (const [key, value] of Object.entries(entry.data.set)) store.set(key, value);
	}
	return Object.fromEntries(store);
}

/** One nested call a script made, as the outer result's details report it. */
export interface CodemodeNestedCall {
	/** Tool call id of the nested call, `<codemode call id>/<n>`. */
	id: string;
	name: string;
	/** Compact JSON of the arguments, truncated for display. */
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	/** Error text, truncated for display. */
	error?: string;
	/** Usage of a nested `task` call, so session stats count it once. */
	usage?: unknown;
}

export interface CodemodeToolDetails {
	calls: CodemodeNestedCall[];
	/** Aggregated usage of nested `task` calls; also read by session stats. */
	usage?: unknown;
	/** Output metadata when the outer result was spilled/truncated. */
	meta?: OutputMeta;
	/** Timeout-clamp notice when the script's `timeout_ms` was clamped to the tool's range or `tools.maxTimeout`. */
	notice?: string;
	/** Nested call budget in force for this execution: 0 means unlimited. */
	maxToolCalls?: number;
	/** Set when the script's own output passed `max_output_tokens`: the budget that applied. */
	outputTruncated?: { maxOutputTokens: number };
}

/** Nested call budget for one script: `tools.codemodeMaxToolCalls`, 0 meaning unlimited. */
export function resolveCodemodeMaxToolCalls(session: ToolSession | undefined): number {
	const value = session ? cfgToolsCodemodeMaxToolCalls.get(session.settings) : 0;
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Resolved deadline of one script: the tool default, a script's `timeout_ms`, both clamped to `tools.maxTimeout`. */
export interface CodemodeDeadline {
	/** Deadline in milliseconds, including time spent waiting for a worker. */
	deadlineMs: number;
	/** The script's `timeout_ms` is advertised only after clamping when it changed. */
	notice?: string;
}

/**
 * Resolve one script's deadline the way `eval` resolves a cell's timeout: an omitted `timeout_ms`
 * uses the tool default (`TOOL_TIMEOUTS.codemode.default`), a script's `timeout_ms` is clamped to
 * the tool's `min`–`max` range, and `tools.maxTimeout` caps both. A clamped request carries the
 * same `[timeout clamped: Xs → Ys]` notice eval and bash emit.
 */
export function resolveCodemodeDeadline(session: ToolSession | undefined, requestedMs?: number): CodemodeDeadline {
	const maxTimeout = session ? cfgToolsMaxTimeout.get(session.settings) : undefined;
	if (requestedMs === undefined) {
		return { deadlineMs: clampTimeout("codemode", undefined, maxTimeout) * 1000 };
	}
	const requestedSec = requestedMs / 1000;
	const effectiveSec = clampTimeout("codemode", requestedSec, maxTimeout);
	return {
		deadlineMs: effectiveSec * 1000,
		...(effectiveSec !== requestedSec ? { notice: formatTimeoutClampNotice(requestedSec, effectiveSec) } : {}),
	};
}

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;

function previewArgs(args: unknown): string {
	if (args === undefined) return "";
	try {
		const json = JSON.stringify(args) ?? "";
		return json.length > ARGS_PREVIEW_CHARS ? `${json.slice(0, ARGS_PREVIEW_CHARS - 3)}...` : json;
	} catch {
		return "";
	}
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function valueText(value: unknown): string {
	return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

/** Lay out the script's output so the model can tell items apart. */
function formatOutput(output: readonly CodemodeOutputItem[]): (TextContent | ImageContent)[] {
	const total = output.filter(item => item.type === "text" && !item.console).length;
	const items: (TextContent | ImageContent)[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "image") {
			items.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else if (item.console) {
			consoleLines.push(item.text);
		} else {
			index++;
			items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text });
		}
	}
	if (consoleLines.length > 0) {
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return items;
}

/** Join adjacent text items into one, each part starting on its own line. */
function joinAdjacentText(items: (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	const joined: (TextContent | ImageContent)[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

function formatError(result: Extract<CodemodeResult, { ok: false }>, calls: readonly CodemodeNestedCall[]): string {
	const { error } = result;
	const head =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: error.kind === "timeout"
				? `Script timed out: ${error.message}`
				: error.kind === "aborted"
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	const summary =
		calls.length === 0
			? "No tool calls were made."
			: `Tool calls made before the failure (they are not undone): ${calls.map(call => `${call.name} (${call.status})`).join(", ")}`;
	return `${head}\n\n${summary}`;
}

/** The wasm: the build-embedded copy in a compiled binary, else the installed `quickjs-wasi` package file. */
function codemodeWasm(): Promise<object> {
	return loadQuickJSWasm(embeddedQuickJSWasmPath ?? undefined);
}

/** Callbacks a launcher uses to report what its VM does (mirrors pi-codemode's internal launcher contract). */
interface CodemodeVmEvents {
	message(message: unknown): void;
	failure(error: CodemodeError): void;
}

/** The host's handle on a running VM. */
interface CodemodeVmChannel {
	post(message: HostToWorkerMessage): void;
	stop(): Promise<void>;
}

/**
 * One worker thread and one QuickJS VM per execution. The self-dispatching CLI host (`omp`) is
 * re-entered with the `__omp_worker_codemode` argv selector so the compiled binary and npm bundle
 * embed the worker entry; a source checkout or SDK import loads `worker-entry.ts` directly.
 */
function codemodeLauncher(options: {
	acquireWorker?: () => () => void;
}): (data: VmStartData, events: CodemodeVmEvents) => Promise<CodemodeVmChannel> {
	return async (data, events) => {
		const wasm = await codemodeWasm();
		const interrupt = new SharedArrayBuffer(4);
		const workerData = { ...data, wasm, interrupt };
		const releaseWorker = options.acquireWorker?.();
		const host = workerHostEntry();
		let worker: Worker;
		try {
			worker = host
				? new Worker(host, { argv: [CODEMODE_WORKER_ARG], workerData })
				: new Worker(new URL("./worker-entry.ts", import.meta.url), { workerData });
		} catch (error) {
			releaseWorker?.();
			throw error;
		}
		if (releaseWorker) worker.once("exit", releaseWorker);
		worker.on("message", (message: unknown) => events.message(message));
		worker.on("error", (error: Error) => {
			events.failure({
				kind: "sandbox",
				name: error.name,
				message: error.message,
			});
		});
		worker.on("exit", (code: number) => {
			events.failure({ kind: "sandbox", message: `Worker exited with code ${code} before the script settled` });
		});
		return {
			post: message => worker.postMessage(message),
			stop: async () => {
				// Bun's terminate() cannot stop a thread spinning in wasm: set the interrupt flag the VM polls first.
				Atomics.store(new Int32Array(interrupt), 0, 1);
				void worker.terminate().catch(() => undefined);
				worker.unref();
			},
		};
	};
}

/** One tool as scripts see it: its declaration and the name scripts call it by. */
export interface CodemodeCallable {
	tool: AgentTool;
	description: string;
}

/** The tools a script may call, minus `codemode` itself. */
export function collectCodemodeCallables(session: ToolSession): CodemodeCallable[] {
	// The eval description's list omits eval-bound MCP tools (`mcp.evalNamespaces` exclusive, or
	// servers above `mcp.namespaceThreshold` with `eval` selected) because their namespaces
	// advertise them. Codemode has no eval prelude carrying those namespaces, so it must see the
	// tools themselves: the full bridge set, which `getEvalBridgeToolNames` reports.
	const names = session.getEvalBridgeToolNames?.() ?? session.getAdvertisedEvalToolNames?.() ?? [];
	const callables: CodemodeCallable[] = [];
	for (const name of names) {
		if (name === CODEMODE_TOOL_NAME) continue;
		const tool = session.getToolForEvalBridge?.(name) ?? session.getToolByName?.(name);
		if (!tool) continue;
		callables.push({ tool, description: tool.description });
	}
	return callables;
}

/** A connecting MCP server whose tools may arrive while a script runs, and the namespace they join. */
export interface CodemodePendingNamespace {
	/** Namespace name the sandbox resolves `<namespace>__<tool>` calls under. */
	namespace: string;
	/** Configured MCP server name. */
	server: string;
}

/** How long a pending-namespace call waits for its server's tools before failing. */
const CODEMODE_PENDING_WAIT_MS = 60_000;

/** Default output budget when a script sets no `max_output_tokens` (pi-codemode's upstream default). */
const CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS = 10_000;

/** Bytes a token is worth when budgeting the script's output (~4 chars/token). */
const CODEMODE_CHARS_PER_TOKEN = 4;

/** The namespace a connecting server will get once its tools arrive, named the same way as any MCP namespace. */
function pendingNamespaceName(server: string): string {
	// Reuse the real grouping so reserved-word suffixes (`fetch` → `fetch_mcp`) match what the
	// server's tools get once they connect.
	const synthetic = { name: createMCPToolName(server, "pending"), mcpServerName: server, mcpToolName: "pending" };
	return (
		groupMCPNamespaces([synthetic as unknown as AgentTool], { taken: new Set(), groupAbove: 0 })[0]?.name ??
		mcpToolNameParts(server, "pending").server
	);
}

/**
 * Connecting MCP servers whose tools are not in the registry yet. A script may call their tools by
 * name (`tools.github.list_pulls(...)`); the call waits for the server's connect (bounded, abortable)
 * and then runs the tool through the normal bridge. Servers already grouped into the catalog are
 * excluded so a reconnecting server's existing tools keep their normal route.
 */
export function collectCodemodePendingNamespaces(
	session: ToolSession,
	catalog: DiscoveryCatalog,
): CodemodePendingNamespace[] {
	const manager = session.mcpManager;
	if (!manager) return [];
	const grouped = new Set(catalog.namespaces.map(namespace => namespace.name));
	const pending: CodemodePendingNamespace[] = [];
	for (const server of manager.listServers()) {
		if (server.status !== "connecting") continue;
		const namespace = pendingNamespaceName(server.name);
		if (grouped.has(namespace)) continue;
		if (pending.some(entry => entry.namespace === namespace)) continue;
		pending.push({ namespace, server: server.name });
	}
	return pending;
}

/** How many MCP tools a server needs before `codemode` groups it into a namespace (`mcp.namespaceThreshold`). */
export function resolveCodemodeNamespaceThreshold(session: ToolSession | undefined): number {
	if (!session) return 0;
	const value = cfgMcpNamespaceThreshold.get(session.settings);
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * The discovery catalog, prompt section, and per-tool declaration samples for a session.
 *
 * MCP servers follow the same rule as `eval` globals and `mcp-<server>` bash commands: a server
 * with more tools than `mcp.namespaceThreshold` becomes one namespace (with prefix groups above
 * the same threshold); smaller servers stay flat `tools.<mcp__server_tool>` calls. Threshold 0
 * disables grouping everywhere.
 */
export function buildCodemodeCatalog(
	callables: readonly CodemodeCallable[],
	namespaceThreshold = 0,
	pendingNamespaces: readonly CodemodePendingNamespace[] = [],
): {
	catalog: DiscoveryCatalog;
	section: string | undefined;
	declarations: Map<string, string>;
	/** Sandbox call names (`<namespace>__<method>`) that resolve to the tool's registry name. */
	aliases: Map<string, string>;
} {
	const tools = callables.map(entry => entry.tool);
	// `buildMCPServerTrees` sizes each server's members regardless of `groupAbove`, so filter
	// servers at or below the threshold out of the namespace list, then group the rest. Match on
	// the tree's raw server names, not its base: `groupMCPNamespaces` renames reserved bases
	// (`fetch` → `fetch_mcp`), so the base is not the namespace's final name.
	const groupedServers = new Set<string>();
	if (namespaceThreshold > 0) {
		for (const tree of buildMCPServerTrees(tools, { groupAbove: namespaceThreshold })) {
			if (tree.size > namespaceThreshold) for (const server of tree.servers) groupedServers.add(server);
		}
	}
	const namespaces =
		groupedServers.size === 0
			? []
			: groupMCPNamespaces(tools, { taken: new Set(), groupAbove: namespaceThreshold }).filter(namespace =>
					namespace.servers.some(server => groupedServers.has(server)),
				);
	const namespaceOf = new Map<string, string>();
	// Aliases let scripts call `tools.<namespace>.<method>` (or `tools.<namespace>__<method>`): the
	// sandbox resolves those by `__`-separated name segments, while registry names are
	// `mcp__<server>_<tool>` and would not resolve under the namespace name.
	const aliases = new Map<string, string>();
	const callableNames = new Set(callables.map(({ tool }) => tool.name));
	for (const namespace of namespaces) {
		for (const method of namespace.methods) {
			namespaceOf.set(method.tool.name, namespace.name);
			const alias = `${namespace.name}__${method.name}`;
			if (!callableNames.has(alias)) aliases.set(alias, method.tool.name);
		}
		for (const group of namespace.groups) {
			for (const method of group.methods) {
				namespaceOf.set(method.tool.name, namespace.name);
				const alias = `${namespace.name}__${group.name}__${method.name}`;
				if (!callableNames.has(alias)) aliases.set(alias, method.tool.name);
			}
		}
	}
	const discoveryTools: DiscoveryTool[] = callables.map(({ tool, description }) => ({
		name: tool.name,
		description,
		inputSchema: toolWireSchema(tool) as DiscoveryTool["inputSchema"],
		namespace: namespaceOf.get(tool.name),
	}));
	const discoveryNamespaces: DiscoveryNamespace[] = [
		...namespaces.map(namespace => ({
			name: namespace.name,
			description: `MCP server ${namespace.servers.join(", ")}`,
			aliases: namespace.servers,
		})),
		// Connecting servers are listed as pending so `api("<namespace>")` waits for them and the
		// section marks them connecting; without the entry a lookup never matches a pending name.
		...pendingNamespaces.map(entry => ({
			name: entry.namespace,
			description: `MCP server ${entry.server} (connecting)`,
			aliases: [entry.server],
			pending: true,
		})),
	];
	const catalog: DiscoveryCatalog = { tools: discoveryTools, namespaces: discoveryNamespaces };
	const declarations = new Map(discoveryTools.map(tool => [tool.name, renderToolSample(tool)] as const));
	// ~1200 tokens of declarations in the prompt; the rest stay one-line names plus `api()` on demand.
	const section = codemodeSection(catalog, 1200);
	return { catalog, section, declarations, aliases };
}

/** The tool description: pi-codemode's fixed description, the live deadline, and the tool section. */
export function codemodeDescription(session: ToolSession | undefined): string {
	let section: string | undefined;
	if (session) {
		const callables = collectCodemodeCallables(session);
		const threshold = resolveCodemodeNamespaceThreshold(session);
		const base = buildCodemodeCatalog(callables, threshold);
		const pending = collectCodemodePendingNamespaces(session, base.catalog);
		section = pending.length > 0 ? buildCodemodeCatalog(callables, threshold, pending).section : base.section;
	}
	const defaultSec = resolveCodemodeDeadline(session, undefined).deadlineMs / 1000;
	const maxTimeout = session ? cfgToolsMaxTimeout.get(session.settings) : undefined;
	const ceiling =
		maxTimeout !== undefined && maxTimeout > 0
			? ` Configured tools.maxTimeout: ${maxTimeout}s caps every script.`
			: "";
	const maxToolCalls = resolveCodemodeMaxToolCalls(session);
	const budget = maxToolCalls > 0 ? ` One script may make at most ${maxToolCalls} nested tool calls.` : "";
	const parts = [
		CODEMODE_DESCRIPTION,
		`A script without \`// @options: {"timeout_ms": …}\` stops after ${defaultSec}s; a requested timeout clamps to 1–3600s. Output beyond \`// @options: {"max_output_tokens": N}\` (default ${CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS}) is middle-elided; a persistent session spills the full text to a \`local://\` artifact.${ceiling}${budget}`,
	];
	if (section) parts.push(`## codemode\n\n${section}`);
	return parts.join("\n\n");
}

/**
 * What a nested call resolves to inside the script: structured data for the built-in tools and
 * MCP `structuredContent`, else the result's text. A failure rejects the script's promise.
 */
function structuredValue(toolName: string, details: Record<string, unknown> | undefined, text: string): unknown {
	if (!details) return undefined;
	if (details.structuredContent !== undefined) return details.structuredContent;
	switch (toolName) {
		case "glob":
			return Array.isArray(details.files)
				? {
						files: details.files,
						count: details.fileCount ?? details.files.length,
						truncated: details.truncated === true,
					}
				: undefined;
		case "grep":
			return typeof details.matchCount === "number"
				? {
						matches: details.fileMatches ?? [],
						count: details.matchCount,
						files: details.files ?? [],
						truncated: details.truncated === true || details.linesTruncated === true,
					}
				: undefined;
		case "bash": {
			// `BashTool` records `details.exitCode` only on a non-zero exit; a non-zero result is an
			// error and rejects the promise before this runs. A successful command therefore has no
			// recorded exit code — 0 by contract — but its details still identify a bash result.
			const isBashResult =
				typeof details.exitCode === "number" ||
				details.timedOut === true ||
				typeof details.timeoutSeconds === "number" ||
				details.timeoutDisabled === true ||
				typeof details.wallTimeMs === "number" ||
				typeof details.wallTimeNoticeEmitted === "boolean" ||
				Array.isArray(details.backgroundJobs);
			if (!isBashResult) return undefined;
			return {
				output: text,
				exit_code: typeof details.exitCode === "number" ? details.exitCode : 0,
				timed_out: details.timedOut === true,
			};
		}
		case "read": {
			// The read tool records the exact continuation line in details.nextOffset for limited pages,
			// unscanned windows, and byte-capped truncations. Fall back to output-meta truncation stats
			// for older results.
			const truncation = isRecord(details.truncation) ? details.truncation : undefined;
			const meta = isRecord(details.meta) ? details.meta : undefined;
			const metaTruncation = meta && isRecord(meta.truncation) ? meta.truncation : undefined;
			const nextOffset =
				typeof details.nextOffset === "number"
					? details.nextOffset
					: typeof metaTruncation?.nextOffset === "number"
						? metaTruncation.nextOffset
						: undefined;
			// A column-capped line (`meta.limits.columnTruncated`) is cut with an ellipsis and no
			// `nextOffset`; it is still a partial read, so it must not report `truncated: false`.
			const limits = meta && isRecord(meta.limits) ? meta.limits : undefined;
			const columnTruncated = limits?.columnTruncated !== undefined && limits.columnTruncated !== null;
			const truncated =
				truncation?.truncated === true ||
				metaTruncation !== undefined ||
				nextOffset !== undefined ||
				columnTruncated;
			return { text, truncated, ...(nextOffset !== undefined ? { nextOffset } : {}) };
		}
		default:
			return undefined;
	}
}

/** Sum the usage of nested `task` calls into one object for session stats. */
function combineCallUsages(calls: readonly CodemodeNestedCall[]): Record<string, unknown> | undefined {
	let total: Record<string, unknown> | undefined;
	for (const call of calls) {
		if (!isRecord(call.usage)) continue;
		const usage = call.usage;
		if (!total) {
			total = { ...usage, cost: isRecord(usage.cost) ? { ...usage.cost } : usage.cost };
			continue;
		}
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
			const value = usage[key];
			if (typeof value === "number")
				total[key] = (typeof total[key] === "number" ? (total[key] as number) : 0) + value;
		}
		const totalCost = isRecord(total.cost) ? total.cost : undefined;
		const callCost = isRecord(usage.cost) ? usage.cost : undefined;
		if (totalCost && callCost) {
			for (const key of Object.keys(callCost)) {
				const value = callCost[key];
				if (typeof value === "number") {
					totalCost[key] = (typeof totalCost[key] === "number" ? (totalCost[key] as number) : 0) + value;
				}
			}
		}
	}
	return total;
}

/** Options for one script execution. */
export interface ExecuteCodemodeOptions {
	toolCallId: string;
	code: string;
	session: ToolSession;
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<CodemodeToolDetails>;
}

/** Run one script in a fresh worker + QuickJS VM. */
export async function executeCodemode(options: ExecuteCodemodeOptions): Promise<AgentToolResult<CodemodeToolDetails>> {
	const { toolCallId, session, signal, onUpdate } = options;
	const startedAt = performance.now();
	let parsed: { code: string; options: { timeoutMs?: number; maxOutputTokens?: number } };
	try {
		parsed = parseCodemodeSource(options.code);
	} catch (error) {
		return {
			content: [
				{
					type: "text",
					text: `Script failed\nScript error:\n${error instanceof Error ? error.message : String(error)}`,
				},
			],
			details: { calls: [] },
			isError: true,
		};
	}
	const { code, options: sourceOptions } = parsed;
	const calls: CodemodeNestedCall[] = [];
	const publish = () => onUpdate?.({ content: [], details: { calls: calls.map(call => ({ ...call })) } });
	publish();

	const callables = collectCodemodeCallables(session);
	const namespaceThreshold = resolveCodemodeNamespaceThreshold(session);
	const baseCatalog = buildCodemodeCatalog(callables, namespaceThreshold);
	const pendingNamespaces = collectCodemodePendingNamespaces(session, baseCatalog.catalog);
	const { catalog, declarations, aliases } =
		pendingNamespaces.length > 0
			? buildCodemodeCatalog(callables, namespaceThreshold, pendingNamespaces)
			: baseCatalog;
	const maxToolCalls = resolveCodemodeMaxToolCalls(session);
	const pendingByName = new Map(pendingNamespaces.map(entry => [entry.namespace, entry]));
	const pendingToolNames = pendingNamespaces.map(entry => entry.namespace);

	const { deadlineMs: deadline, notice } = resolveCodemodeDeadline(session, sourceOptions.timeoutMs);
	const waitStartedAt = performance.now();
	const admission = await reserveCodemodeWorker(signal, Math.min(deadline, CODEMODE_WORKER_WAIT_MS));
	const waitedMs = performance.now() - waitStartedAt;
	if (admission !== "reserved") {
		const waited = ((performance.now() - startedAt) / 1000).toFixed(1);
		const reason = signal?.reason;
		const error =
			admission === "aborted"
				? `Script aborted: ${reason instanceof Error ? reason.message : "Execution aborted"}`
				: deadline <= CODEMODE_WORKER_WAIT_MS
					? `Script timed out: Execution timed out after ${deadline} ms while waiting for a free codemode worker`
					: `No codemode worker became free within ${CODEMODE_WORKER_WAIT_MS / 1000} seconds. All ${maxCodemodeWorkers()} workers are held by other scripts. Retry after they finish.`;
		return {
			content: [
				{ type: "text", text: `Script failed\nWall time ${waited} seconds\nOutput:\n` },
				...(notice ? [{ type: "text" as const, text: notice }] : []),
				{ type: "text", text: `Script error:\n${error}\n\nThe script did not start.` },
			],
			details: { calls: [], ...(notice ? { notice } : {}), maxToolCalls },
			isError: true,
		};
	}
	let reserved = true;

	/** Record, budget-check, run, and map one nested call; `toolName` is what the script called. */
	const runNestedCall = async (
		toolName: string,
		args: unknown,
		callSignal: AbortSignal,
		resolveToolName: () => Promise<string>,
	): Promise<unknown> => {
		const record: CodemodeNestedCall = {
			id: `${toolCallId}/?`,
			name: toolName,
			args: previewArgs(args),
			status: "running",
		};
		calls.push(record);
		publish();
		const rowStartedAt = performance.now();
		if (maxToolCalls > 0 && calls.length > maxToolCalls) {
			// Budget exhausted: fail this call inside the script without running the tool. A script
			// can catch it, but no further tool runs until the script ends.
			const message = `Tool call budget exceeded: this script may make at most ${maxToolCalls} nested tool calls (tools.codemodeMaxToolCalls). ${calls.length - 1} already ran.`;
			record.durationMs = 0;
			record.status = "error";
			record.error = message;
			publish();
			throw new Error(message);
		}
		try {
			const resolvedName = await resolveToolName();
			record.name = resolvedName;
			const value = await callSessionTool(resolvedName, args, {
				session,
				parentToolCallId: toolCallId,
				signal: callSignal,
				cellTimeoutMs: Number.isFinite(deadline) ? deadline : undefined,
			});
			record.durationMs = performance.now() - rowStartedAt;
			const valueRecord: Record<string, unknown> | undefined = isRecord(value) ? value : undefined;
			const details = valueRecord && isRecord(valueRecord.details) ? valueRecord.details : undefined;
			// Record salvaged task usage even on a failed task: the subagent's tokens were spent
			// regardless, and TaskTool attaches `details.usage` to error results.
			if (resolvedName === "task" && details && details.usage !== undefined) record.usage = details.usage;
			if (valueRecord && valueRecord.isError === true) {
				const message = String(valueRecord.text ?? `Tool "${resolvedName}" failed`);
				record.status = "error";
				record.error =
					message.length > ERROR_PREVIEW_CHARS ? `${message.slice(0, ERROR_PREVIEW_CHARS - 3)}...` : message;
				publish();
				throw new Error(message);
			}
			// Prewalk arming happens inside `runSessionTool` (eval tool-bridge), shared with eval `tool.*`.
			record.status = "ok";
			publish();
			if (typeof value === "string") {
				const structured = structuredValue(resolvedName, details, value);
				return structured !== undefined ? structured : value;
			}
			const text = valueRecord && typeof valueRecord.text === "string" ? valueRecord.text : textOf(value as never);
			const structured = structuredValue(resolvedName, details, text);
			return structured !== undefined ? structured : text;
		} catch (error) {
			record.durationMs = performance.now() - rowStartedAt;
			record.status = callSignal.aborted ? "cancelled" : "error";
			const message = error instanceof Error ? error.message : String(error);
			record.error =
				message.length > ERROR_PREVIEW_CHARS ? `${message.slice(0, ERROR_PREVIEW_CHARS - 3)}...` : message;
			publish();
			throw error;
		}
	};

	const sandboxTools: CodemodeTool[] = [
		...callables.map(({ tool }) => ({
			name: tool.name,
			description: declarations.get(tool.name),
			execute: (args: unknown, { signal: callSignal }: { signal: AbortSignal }) =>
				runNestedCall(tool.name, args, callSignal, async () => tool.name),
		})),
		// `<namespace>__<method>` aliases: the sandbox resolves `tools.<namespace>.<method>` to the
		// `__`-joined name, which is not the registry name for MCP tools (`mcp__<server>_<tool>`).
		...[...aliases].map(([alias, targetName]) => ({
			name: alias,
			description: declarations.get(targetName),
			execute: (args: unknown, { signal: callSignal }: { signal: AbortSignal }) =>
				runNestedCall(alias, args, callSignal, async () => targetName),
		})),
	];

	/** Wait until a connecting server's tools are registered (bounded, abortable), then find the named tool. */
	const resolvePendingTool = async (requestedName: string, callSignal: AbortSignal): Promise<string> => {
		const namespace = pendingNamespaceOf(requestedName, pendingToolNames);
		const entry = namespace === undefined ? undefined : pendingByName.get(namespace);
		if (!entry) throw new Error(`Tool "${requestedName}" is not available`);
		const manager = session.mcpManager;
		if (!manager) throw new Error(`Tool "${requestedName}" is not available: MCP is disabled in this session`);
		const wait = manager.waitForPendingConnections();
		const timeout = Promise.withResolvers<"timeout">();
		const timer = setTimeout(() => timeout.resolve("timeout"), CODEMODE_PENDING_WAIT_MS);
		const aborted = Promise.withResolvers<"aborted">();
		const onAbort = () => aborted.resolve("aborted");
		callSignal.addEventListener("abort", onAbort, { once: true });
		try {
			const outcome = await Promise.race([wait.then(() => "connected" as const), timeout.promise, aborted.promise]);
			if (outcome === "aborted") throw new Error(`Tool "${requestedName}" was cancelled`);
			if (outcome === "timeout") {
				throw new Error(
					`Tool "${requestedName}" is not available: ${entry.namespace} is still connecting after ${CODEMODE_PENDING_WAIT_MS / 1000} seconds`,
				);
			}
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("Tool ")) throw error;
			throw new Error(
				`Tool "${requestedName}" is not available: ${entry.namespace} failed to connect: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			clearTimeout(timer);
			callSignal.removeEventListener("abort", onAbort);
		}
		const arrived = collectCodemodeCallables(session).filter(({ tool }) => {
			const route = mcpToolRoute(tool);
			return route?.server === entry.server;
		});
		const match = findToolNamed(
			arrived.map(({ tool }) => tool),
			requestedName,
		);
		if (match) return match.name;
		// The script may have written the tool's bare name under the namespace (`tools.github.list_pulls`).
		const bare = requestedName.startsWith(`${entry.namespace}__`)
			? requestedName.slice(entry.namespace.length + 2)
			: requestedName;
		const byBare = arrived.find(
			({ tool }) => comparableName(tool.name) === comparableName(createMCPToolName(entry.server, bare)),
		);
		if (byBare) return byBare.tool.name;
		const listed = arrived.map(({ tool }) => tool.name);
		throw new Error(
			listed.length === 0
				? `Tool "${requestedName}" is not available: ${entry.namespace} connected but exposes no tools`
				: `Tool "${requestedName}" is not available: ${entry.namespace} has no such tool. Its tools: ${listed.slice(0, 10).join(", ")}${listed.length > 10 ? ", ..." : ""}`,
		);
	};

	const discoveryGlobals: CodemodeTool[] = DISCOVERY_GLOBALS.map(name => ({
		name,
		spread: true,
		signature:
			name === "api"
				? "(...namesOrQueries: unknown[]): string"
				: name === "searchTools"
					? "(query: string, options?: { limit?: number; namespace?: string }): unknown"
					: name === "describeTool"
						? "(name: string): string | undefined"
						: "(name: string): unknown",
		execute: async (args, { signal: callSignal }) => {
			const list = Array.isArray(args) ? args : [args];
			// A lookup that names a connecting namespace waits for it, a minute at most.
			const pendingNamed = namedNamespaces(catalog, name, list)
				.filter(namespace => pendingByName.has(namespace.name))
				.map(namespace => namespace.name);
			if (pendingNamed.length > 0) {
				await session.mcpManager?.waitForPendingConnections().catch(() => undefined);
				if (callSignal.aborted) throw new Error("Discovery lookup was cancelled");
			}
			return discover(catalog, name, list);
		},
	}));

	let sandbox: CodemodeSandboxBase | undefined;
	let result: CodemodeResult;
	const store = readCodemodeStore(session.sessionManager?.getBranch?.() ?? []);
	try {
		sandbox = new CodemodeSandboxBase(
			{
				tools: sandboxTools,
				globals: discoveryGlobals,
				timeoutMs: Math.max(1, Math.round(deadline - waitedMs)),
				memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
			},
			codemodeLauncher({
				acquireWorker: () => {
					if (!reserved) throw new Error("The script already settled");
					reserved = false;
					return releaseCodemodeWorker;
				},
			}),
		);
		result = await sandbox.execute(code, {
			signal,
			store,
			...(pendingToolNames.length > 0
				? {
						pendingNamespaces: pendingToolNames,
						executePending: (name, args, { signal: callSignal }) =>
							runNestedCall(name, args, callSignal, () => resolvePendingTool(name, callSignal)),
					}
				: {}),
		});
	} finally {
		await sandbox?.close();
		if (reserved) {
			reserved = false;
			releaseCodemodeWorker();
		}
	}
	for (const call of calls) {
		if (call.status === "running") call.status = "cancelled";
	}

	const scriptOutput = [...result.output];
	if (result.ok) {
		const { set, delete: deleted } = result.storeWrites;
		if (Object.keys(set).length > 0 || deleted.length > 0) {
			session.sessionManager?.appendCustomEntry?.(CODEMODE_STORE_ENTRY_TYPE, { set, delete: deleted });
		}
		if (result.value !== undefined) scriptOutput.push({ type: "text", text: valueText(result.value) });
	}
	const items = formatOutput(scriptOutput);
	if (!result.ok) items.push({ type: "text", text: `Script error:\n${formatError(result, calls)}` });
	let output = joinAdjacentText(items);
	// `// @options: {"max_output_tokens": N}` bounds the script's own output (not nested tool
	// results, which the tools' own spill paths already bound). Chars ≈ tokens ÷ 4. Over budget:
	// keep head and tail, save the full text as a session artifact when one is available, and
	// point at it with the same `local://N.log` spill the outer tool wrapper uses.
	const maxOutputTokens =
		typeof sourceOptions.maxOutputTokens === "number" && sourceOptions.maxOutputTokens > 0
			? Math.floor(sourceOptions.maxOutputTokens)
			: CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS;
	let outputTruncated: { maxOutputTokens: number } | undefined;
	const outputText = output.map(block => (block.type === "text" ? block.text : "")).join("\n");
	const outputBudget = maxOutputTokens * CODEMODE_CHARS_PER_TOKEN;
	if (Buffer.byteLength(outputText, "utf-8") > outputBudget) {
		const truncated = truncateMiddle(outputText, {
			maxBytes: outputBudget,
			maxHeadBytes: Math.floor(outputBudget / 2),
		});
		let artifactId: string | undefined;
		try {
			// Same spill path bash uses: an allocated artifact file the read tool serves at `local://`.
			const artifact = await session.allocateOutputArtifact?.();
			if (artifact?.path) {
				await Bun.write(artifact.path, outputText);
				artifactId = artifact.id;
			}
		} catch (error) {
			logger.warn("Failed to spill codemode output to artifact", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		const elided = truncated.totalBytes - (truncated.outputBytes ?? 0);
		output = [
			{
				type: "text",
				text: `${truncated.content}\n[output truncated to ~${maxOutputTokens} tokens: ${elided} bytes elided from the middle${artifactId !== undefined ? ` — full output: ${spillUrl(artifactId)}` : ""}]`,
			},
		];
		outputTruncated = { maxOutputTokens };
	}
	const wallTime = ((performance.now() - startedAt) / 1000).toFixed(1);
	const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${wallTime} seconds\nOutput:\n`;
	const taskUsage = combineCallUsages(calls);
	return {
		content: [
			{ type: "text", text: header },
			...(notice ? [{ type: "text" as const, text: notice }] : []),
			...output,
		],
		details: {
			calls: calls.map(call => ({ ...call })),
			...(taskUsage ? { usage: taskUsage } : {}),
			...(notice ? { notice } : {}),
			maxToolCalls,
			...(outputTruncated ? { outputTruncated } : {}),
		},
		...(result.ok ? {} : { isError: true }),
	};
}
