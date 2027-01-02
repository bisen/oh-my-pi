/**
 * `/graph`'s I/O side: stream a session family's transcripts for the few
 * entries the graph model needs (session headers, spawn records, IRC
 * messages) without parsing every line, and scope the live agent registry to
 * the family.
 *
 * Transcripts are JSONL and can be megabytes, so each line is screened with a
 * substring check and only candidate lines are `JSON.parse`d. Activity end
 * times come from file mtimes, not from reading to the last entry.
 */
import * as fs from "node:fs";
import * as readline from "node:readline";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { type AgentRegistryApi, AgentRegistry, MAIN_AGENT_ID } from "../../../registry/agent-registry";
import { isSessionTreeRef } from "../../../registry/persisted-agents";
import { listSubSessionFiles } from "../../../session/sub-sessions";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, parseLifecycleEvent } from "../../../vibe/lifecycle";
import {
	buildFamilyGraph,
	type FamilyGraph,
	type FamilyLiveAgent,
	type FamilySpawnRecord,
	type FamilyTranscriptScan,
	familyExcerpt,
} from "./session-family-graph";

/** Marks a line as a persisted session header (the first entry of every transcript). */
const HEADER_MARK = '"type":"session"';
const IRC_INCOMING_MARK = '"irc:incoming"';
const PARENT_IRC_MARK = '"parentIrc"';
const TASK_RESULT_MARK = '"toolName":"task"';
const TASK_CALL_MARK = '"name":"task"';
const VIBE_MARK = `"${VIBE_LIFECYCLE_CUSTOM_TYPE}"`;

function timeOf(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function parseLine(line: string): Record<string, unknown> | undefined {
	if (!line.startsWith("{")) return undefined;
	try {
		const value: unknown = JSON.parse(line);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** A spawn record from a task result/progress entry, keyed by its allocated agent id. */
function taskSpawnRecord(source: Record<string, unknown>, time: number): FamilySpawnRecord | undefined {
	if (typeof source.id !== "string" || !source.id) return undefined;
	const label = typeof source.agent === "string" ? source.agent : undefined;
	const summary = familyExcerpt(typeof source.description === "string" ? source.description : source.task);
	return {
		childId: source.id,
		time,
		via: "task",
		...(label ? { label } : {}),
		...(summary ? { summary } : {}),
	};
}

/** A task call's arguments: either an object or its JSON string. */
function taskCallArgs(raw: unknown): Record<string, unknown> | undefined {
	if (isRecord(raw)) return raw;
	if (typeof raw !== "string") return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Stream one transcript and extract what the graph model needs. Screens each
 * line for the handful of markers first; non-candidates are never parsed.
 */
export async function scanTranscriptFile(file: string): Promise<FamilyTranscriptScan> {
	let timestamp: number | undefined;
	let lastActivity: number | undefined;
	try {
		lastActivity = (await fs.promises.stat(file)).mtimeMs;
	} catch {
		// A transcript removed mid-scan: keep whatever the stream yields.
	}
	const scan: FamilyTranscriptScan = { key: "", parentKey: null, file, spawns: [], messages: [] };
	/** Speculative spawns from a `task` tool call, keyed by call id; a result with the allocated ids replaces them. */
	const pendingTaskSpawns = new Map<string, FamilySpawnRecord[]>();
	const streams = fs.createReadStream(file, { encoding: "utf8" });
	// A transcript may be missing (a fresh session persists lazily on first
	// append, so `getSessionFile()` can name a file that does not exist yet) or
	// vanish mid-read; treat that as an empty/partial scan, never a thrown
	// error — the stream's own error handler keeps it from crashing the TUI.
	let streamError: unknown;
	streams.on("error", err => {
		streamError = err;
	});
	const lines = readline.createInterface({ input: streams, crlfDelay: Number.POSITIVE_INFINITY });
	try {
		for await (const line of lines) {
			if (line.length < 2) continue;
			if (timestamp === undefined && line.includes(HEADER_MARK)) {
				const entry = parseLine(line);
				if (entry?.type === "session") {
					timestamp = timeOf(entry.timestamp);
					scan.sessionId = typeof entry.id === "string" ? entry.id : undefined;
					scan.title = typeof entry.title === "string" && entry.title.trim() ? entry.title : undefined;
					scan.forkTrigger = typeof entry.forkTrigger === "string" ? entry.forkTrigger : undefined;
					continue;
				}
			}
			if (line.includes(IRC_INCOMING_MARK)) {
				const entry = parseLine(line);
				if (entry?.type === "custom_message" && entry.customType === "irc:incoming") {
					const details = isRecord(entry.details) ? entry.details : undefined;
					const from = typeof details?.from === "string" ? details.from : undefined;
					const time = timeOf(entry.timestamp);
					if (from && time !== undefined) {
						const excerpt = familyExcerpt(details?.message ?? entry.content);
						scan.messages.push({ from, time, via: "irc", ...(excerpt ? { excerpt } : {}) });
					}
					continue;
				}
			}
			if (line.includes(PARENT_IRC_MARK)) {
				const entry = parseLine(line);
				const message = entry?.type === "message" && isRecord(entry.message) ? entry.message : undefined;
				const parentIrc = message && isRecord(message.parentIrc) ? message.parentIrc : undefined;
				const from = typeof parentIrc?.from === "string" ? parentIrc.from : undefined;
				const time = timeOf(entry?.timestamp);
				if (from && time !== undefined) {
					const excerpt = familyExcerpt(parentIrc?.body);
					scan.messages.push({ from, time, via: "steer", ...(excerpt ? { excerpt } : {}) });
					continue;
				}
			}
			if (line.includes(TASK_RESULT_MARK) || line.includes(TASK_CALL_MARK)) {
				const entry = parseLine(line);
				const message = entry?.type === "message" && isRecord(entry.message) ? entry.message : undefined;
				if (!message) continue;
				const time = timeOf(entry?.timestamp);
				if (message.role === "toolResult" && message.toolName === "task" && time !== undefined) {
					const details = isRecord(message.details) ? message.details : undefined;
					// Synchronous results carry the finished children; background spawns report
					// them in `progress` with their ALLOCATED agent id (which nests under the
					// parent's id, e.g. `Scout.Helper`), not the requested name.
					const results = Array.isArray(details?.results) ? details.results : [];
					const progress = Array.isArray(details?.progress) ? details.progress : [];
					const allocated: FamilySpawnRecord[] = [];
					for (const source of results.length > 0 ? results : progress) {
						if (!isRecord(source)) continue;
						const record = taskSpawnRecord(source, time);
						if (record) allocated.push(record);
					}
					if (allocated.length === 0 && isRecord(details?.async)) {
						const jobIds = Array.isArray(details.async.jobIds) ? details.async.jobIds : [];
						for (const id of jobIds.length > 0 ? jobIds : [details.async.jobId]) {
							if (typeof id !== "string" || !id) continue;
							allocated.push({ childId: id, time, via: "task" });
						}
					}
					if (allocated.length > 0) {
						const callId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
						const requested = callId ? pendingTaskSpawns.get(callId) : undefined;
						if (requested) {
							for (const record of requested) {
								const index = scan.spawns.indexOf(record);
								if (index >= 0) scan.spawns.splice(index, 1);
							}
							// Keep the call's spawn time (a sync result lands at completion) and
							// its label/summary when the result entry lacks them.
							for (let i = 0; i < allocated.length; i++) {
								const fromCall = requested[i];
								if (!fromCall) continue;
								allocated[i]!.time = Math.min(allocated[i]!.time, fromCall.time);
								if (!allocated[i]!.label && fromCall.label) allocated[i]!.label = fromCall.label;
								if (!allocated[i]!.summary && fromCall.summary) allocated[i]!.summary = fromCall.summary;
							}
							if (callId) pendingTaskSpawns.delete(callId);
						}
						scan.spawns.push(...allocated);
					}
					continue;
				}
				if (message.role === "assistant" && Array.isArray(message.content) && time !== undefined) {
					for (const part of message.content) {
						// A task call's spawn target: `arguments.name` for a single agent, `arguments.tasks[]` for a batch.
						if (!isRecord(part) || part.type !== "toolCall" || part.name !== "task") continue;
						const args = taskCallArgs(part.arguments);
						if (!args) continue;
						const requested: Record<string, unknown>[] = [
							...(Array.isArray(args.tasks) ? args.tasks : []),
							...(Array.isArray(args.agents) ? args.agents : []),
						].filter(isRecord);
						if (typeof args.name === "string" && args.name) requested.push(args);
						const records: FamilySpawnRecord[] = [];
						for (const entry of requested) {
							const childId = typeof entry.name === "string" ? entry.name : undefined;
							if (!childId) continue;
							const label = typeof entry.agent === "string" ? entry.agent : undefined;
							const summary = familyExcerpt(
								typeof entry.description === "string" ? entry.description : entry.task,
							);
							records.push({
								childId,
								time,
								via: "task",
								...(label ? { label } : {}),
								...(summary ? { summary } : {}),
							});
						}
						if (records.length === 0) continue;
						if (typeof part.id === "string") pendingTaskSpawns.set(part.id, records);
						scan.spawns.push(...records);
					}
				}
				continue;
			}
			if (line.includes(VIBE_MARK)) {
				const entry = parseLine(line);
				if (entry?.type === "custom" && entry.customType === VIBE_LIFECYCLE_CUSTOM_TYPE) {
					const event = parseLifecycleEvent(entry.data);
					if (event?.action === "spawn" && event.childSessionFile === `${event.id}.jsonl`) {
						const label = event.agent || undefined;
						scan.spawns.push({
							childId: event.id,
							time: event.createdAt,
							via: "vibe",
							...(label ? { label } : {}),
						});
					}
				}
			}
		}
	} catch (err) {
		if (!isEnoent(err)) throw err;
	} finally {
		lines.close();
		streams.destroy();
	}
	// Some runtimes end the iterator on a stream error instead of rejecting it;
	// rethrow anything but a missing file so the overlay can show a real error.
	if (streamError && !isEnoent(streamError)) throw streamError;
	scan.timestamp = timestamp;
	scan.lastActivity = Math.max(lastActivity ?? 0, ...scan.messages.map(m => m.time), ...scan.spawns.map(s => s.time));
	if (scan.lastActivity === 0) scan.lastActivity = undefined;
	return scan;
}

/**
 * Scan the whole family of `sessionFile`: the main transcript plus every child
 * transcript beside it (advisors included, as read-only nodes), each before
 * its own children.
 */
export async function scanFamilyTranscripts(sessionFile: string): Promise<FamilyTranscriptScan[]> {
	const scans: FamilyTranscriptScan[] = [];
	const root = await scanTranscriptFile(sessionFile);
	root.key = "";
	root.parentKey = null;
	scans.push(root);
	const children = await listSubSessionFiles(sessionFile, { includeAdvisors: true, includeCompressed: true });
	for (const child of children) {
		if (!child.file.endsWith(".jsonl")) continue;
		const scan = await scanTranscriptFile(child.file);
		// A transcript that was listed but never written (or vanished since)
		// carries no data: skip it so the parent's spawn record, if any, shows
		// a pending node instead of an empty shell.
		if (
			scan.sessionId === undefined &&
			scan.timestamp === undefined &&
			scan.lastActivity === undefined &&
			scan.spawns.length === 0 &&
			scan.messages.length === 0
		) {
			continue;
		}
		scan.key = child.key;
		scan.parentKey = child.parent;
		scan.aborted = child.aborted;
		scans.push(scan);
	}
	return scans;
}

/** Live registry refs that belong to the session family of `sessionFile`. */
export function liveFamilyAgents(
	sessionFile: string,
	registry: AgentRegistryApi = AgentRegistry.global(),
): FamilyLiveAgent[] {
	const live: FamilyLiveAgent[] = [];
	for (const ref of registry.list()) {
		if (ref.id === MAIN_AGENT_ID) continue;
		if (!isSessionTreeRef(ref, sessionFile)) continue;
		live.push({
			id: ref.id,
			...(ref.parentId ? { parentId: ref.parentId } : {}),
			status: ref.status,
			createdAt: ref.createdAt,
			lastActivity: ref.lastActivity,
			...(ref.displayName ? { displayName: ref.displayName } : {}),
		});
	}
	return live;
}

/** Scan the family and build its graph, merging live registry state when available. */
export async function loadFamilyGraph(
	sessionFile: string,
	options: { registry?: AgentRegistryApi } = {},
): Promise<FamilyGraph> {
	const [scans, live] = await Promise.all([
		scanFamilyTranscripts(sessionFile),
		Promise.resolve()
			.then(() => liveFamilyAgents(sessionFile, options.registry))
			.catch(() => [] as FamilyLiveAgent[]),
	]);
	return buildFamilyGraph(scans, live);
}
