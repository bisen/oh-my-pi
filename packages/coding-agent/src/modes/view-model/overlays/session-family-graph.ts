/**
 * The `/graph` overlay's model: one session family (the main session and its
 * subagents, vibe workers and advisors) as nodes, spawn and message edges,
 * and a time-ordered event list for timeline replay.
 *
 * Pure data, no I/O: {@link scanFamilyTranscripts} (session-family-scan.ts)
 * feeds persisted transcripts and the live agent registry into
 * {@link buildFamilyGraph}; {@link familyStateAt} answers what the graph
 * showed at any point in time.
 */
import { MAIN_AGENT_ID } from "../../../registry/agent-hub-types";

/** What a family node is. */
export type FamilyNodeKind = "main" | "task" | "vibe" | "advisor" | "fork" | "continuation";

/** Live lifecycle state, or the derived ones for persisted-only nodes. */
export type FamilyNodeStatus = "running" | "idle" | "parked" | "aborted" | "ended" | "pending";

/** How a child session came to exist. */
export type FamilySpawnVia = "lineage" | "task" | "vibe";

/** One node of the family graph: a session or subagent. */
export interface FamilyNode {
	/** Graph key: `Main` for the root, else the slash-joined sub-session key (`ToolAsk/Helper`). */
	id: string;
	/** Bare agent id (`Main`, `ToolAsk`, `Helper`): how IRC names the agent. */
	agentId: string;
	parentId?: string;
	label: string;
	kind: FamilyNodeKind;
	/** Transcript path, when known. */
	file?: string;
	/** First timestamp the node existed at (epoch ms). */
	spawnTime: number;
	/** Last activity timestamp (epoch ms); `>= spawnTime`. */
	lastActivity: number;
	status: FamilyNodeStatus;
	spawnVia?: FamilySpawnVia;
	/** One line on what the node was spawned to do. */
	summary?: string;
}

/** One edge of the family graph: a spawn (solid) or a message (dashed, arrowed). */
export interface FamilyEdge {
	id: string;
	kind: "spawn" | "message";
	from: string;
	to: string;
	/** When the edge appears: the child's spawn time, or the message's send time. */
	time: number;
	via?: FamilySpawnVia | "irc" | "steer";
	/** Message excerpt, for the message edges. */
	excerpt?: string;
}

export type FamilyEventKind = "spawn" | "message" | "end";

/** One point on the replay timeline. */
export interface FamilyEvent {
	time: number;
	kind: FamilyEventKind;
	nodeId?: string;
	edgeId?: string;
}

/** The whole graph plus its timeline. */
export interface FamilyGraph {
	nodes: readonly FamilyNode[];
	edges: readonly FamilyEdge[];
	events: readonly FamilyEvent[];
	minTime: number;
	maxTime: number;
	/**
	 * Compressed-timeline model over {@link FamilyGraph.events}: wall-clock idle
	 * gaps are collapsed so the axis spans active time only. Rebuild with
	 * {@link buildFamilyTimeline} to customize the gap threshold.
	 */
	timeline: FamilyTimeline;
}

/** A spawn record found in a parent transcript. */
export interface FamilySpawnRecord {
	/** Bare agent id of the child. */
	childId: string;
	time: number;
	via: "task" | "vibe";
	label?: string;
	summary?: string;
}

/** A message record found in a recipient transcript. */
export interface FamilyMessageRecord {
	/** Sender's agent id (`Main`, `Helper`, …). */
	from: string;
	time: number;
	via: "irc" | "steer";
	excerpt?: string;
}

/** What the scanner extracted from one transcript (the root or a sub-session). */
export interface FamilyTranscriptScan {
	/** `""` for the main session, else the slash-joined sub-session key. */
	key: string;
	parentKey: string | null;
	sessionId?: string;
	file?: string;
	title?: string;
	/** Header timestamp (epoch ms). */
	timestamp?: number;
	forkTrigger?: string;
	/** Tombstone sidecar next to the transcript. */
	aborted?: boolean;
	/** File mtime, or the latest activity seen (epoch ms). */
	lastActivity?: number;
	spawns: FamilySpawnRecord[];
	messages: FamilyMessageRecord[];
}

/** A live registry ref scoped to this session family. */
export interface FamilyLiveAgent {
	id: string;
	parentId?: string;
	status: "running" | "idle" | "parked" | "aborted";
	createdAt: number;
	lastActivity: number;
	displayName?: string;
}

function kindOf(forkTrigger: string | undefined, via: FamilySpawnVia | undefined, agentId: string): FamilyNodeKind {
	if (agentId.startsWith("__advisor")) return "advisor";
	if (via === "vibe" || forkTrigger === "tan") return "vibe";
	if (via === "task" || forkTrigger === "task") return "task";
	if (forkTrigger === "continuation") return "continuation";
	return "fork";
}

function bareAgentId(key: string): string {
	if (key === "") return MAIN_AGENT_ID;
	const slash = key.lastIndexOf("/");
	return slash >= 0 ? key.slice(slash + 1) : key;
}

function excerptOf(text: unknown): string | undefined {
	if (typeof text !== "string") return undefined;
	const line = text.replace(/\s+/g, " ").trim();
	if (!line) return undefined;
	return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/**
 * Build the family graph from scanned transcripts and live registry refs.
 *
 * Persisted transcripts supply the lineage (`parentKey`), spawn records from
 * the parent (`task` calls, vibe lifecycle entries) and messages recorded in
 * the recipient; the live registry overrides status, activity and any node the
 * scan has not seen yet.
 */
export function buildFamilyGraph(
	scans: readonly FamilyTranscriptScan[],
	live: readonly FamilyLiveAgent[] = [],
): FamilyGraph {
	const nodes = new Map<string, FamilyNode>();
	const spawnRecords = new Map<string, FamilySpawnRecord>();
	const liveById = new Map<string, FamilyLiveAgent>();

	const ensureNode = (init: {
		id: string;
		parentId?: string;
		label?: string;
		kind: FamilyNodeKind;
		file?: string;
		spawnTime: number;
		lastActivity: number;
		status?: FamilyNodeStatus;
		spawnVia?: FamilySpawnVia;
		summary?: string;
	}): FamilyNode => {
		const existing = nodes.get(init.id);
		if (existing) return existing;
		const node: FamilyNode = {
			id: init.id,
			agentId: bareAgentId(init.id),
			...(init.parentId ? { parentId: init.parentId } : {}),
			label: init.label ?? bareAgentId(init.id),
			kind: init.kind,
			...(init.file ? { file: init.file } : {}),
			spawnTime: init.spawnTime,
			lastActivity: Math.max(init.spawnTime, init.lastActivity),
			status: init.status ?? "ended",
			...(init.spawnVia ? { spawnVia: init.spawnVia } : {}),
			...(init.summary ? { summary: init.summary } : {}),
		};
		nodes.set(init.id, node);
		return node;
	};

	// 1. Every scanned transcript is a node; the root is the main session.
	const sortedScans = [...scans].sort((a, b) => a.key.localeCompare(b.key));
	for (const scan of sortedScans) {
		const id = scan.key === "" ? MAIN_AGENT_ID : scan.key;
		const parentId = scan.parentKey ? scan.parentKey : scan.key === "" ? undefined : MAIN_AGENT_ID;
		const agentId = bareAgentId(scan.key);
		const kind = scan.key === "" ? "main" : kindOf(scan.forkTrigger, undefined, agentId);
		const spawnTime = scan.timestamp ?? scan.lastActivity ?? 0;
		ensureNode({
			id,
			...(parentId ? { parentId } : {}),
			label: scan.title?.trim() || agentId,
			kind,
			...(scan.file ? { file: scan.file } : {}),
			spawnTime,
			lastActivity: Math.max(spawnTime, scan.lastActivity ?? spawnTime),
			status: scan.aborted ? "aborted" : scan.key === "" ? "idle" : "ended",
		});
	}

	/**
	 * Resolve a spawn record to its child node id. A parent transcript names the
	 * requested child (`Helper`), while a nested child's allocated agent id and
	 * transcript key carry the parent's id as a dot prefix (`Scout.Helper` under
	 * key `Scout/Scout.Helper`); match the discovered child under this parent by
	 * its agent id when the direct key is absent.
	 */
	const resolveSpawnId = (parentId: string, parentKey: string, childId: string): string => {
		const direct = parentKey === "" ? childId : `${parentKey}/${childId}`;
		if (nodes.has(direct)) return direct;
		const names = new Set([childId.toLowerCase()]);
		if (parentKey !== "") names.add(`${bareAgentId(parentKey)}.${childId}`.toLowerCase());
		for (const node of nodes.values()) {
			if (node.parentId !== parentId) continue;
			if (names.has(node.agentId.toLowerCase())) return node.id;
		}
		// The allocated id may itself be nested (`Scout.Helper.Sub`): match its last dotted segment.
		for (const node of nodes.values()) {
			if (node.parentId !== parentId) continue;
			const dot = node.agentId.lastIndexOf(".");
			if (dot >= 0 && node.agentId.slice(dot + 1).toLowerCase() === childId.toLowerCase()) return node.id;
		}
		return direct;
	};

	// 2. Spawn records from parent transcripts: refine existing children or add pending nodes.
	for (const scan of sortedScans) {
		const parentId = scan.key === "" ? MAIN_AGENT_ID : scan.key;
		for (const record of scan.spawns) {
			const id = resolveSpawnId(parentId, scan.key, record.childId);
			const existing = nodes.get(id);
			const agentId = bareAgentId(id);
			if (existing) {
				existing.spawnTime = Math.min(existing.spawnTime, record.time);
				existing.lastActivity = Math.max(existing.lastActivity, existing.spawnTime);
				existing.spawnVia ??= record.via;
				if (record.summary && !existing.summary) existing.summary = record.summary;
				if (existing.kind !== "main" && existing.kind !== "advisor") {
					existing.kind = kindOf(undefined, record.via, agentId);
				}
			} else {
				ensureNode({
					id,
					parentId,
					// A record's label is a display name only when it is not the generic tool kind.
					...(record.label && record.label !== "task" ? { label: record.label } : {}),
					kind: kindOf(undefined, record.via, agentId),
					spawnTime: record.time,
					lastActivity: record.time,
					status: "pending",
					spawnVia: record.via,
					...(record.summary ? { summary: record.summary } : {}),
				});
			}
			const prior = spawnRecords.get(id);
			if (!prior || record.time < prior.time) spawnRecords.set(id, record);
		}
	}

	// 3. Live registry refs: status, activity, and nodes not yet on disk.
	const byAgentId = new Map<string, FamilyNode>();
	const indexByAgentId = (): void => {
		byAgentId.clear();
		for (const node of nodes.values()) {
			if (!byAgentId.has(node.agentId)) byAgentId.set(node.agentId, node);
		}
	};
	indexByAgentId();
	for (const ref of live) liveById.set(ref.id, ref);
	for (const ref of live) {
		let node = nodes.get(ref.id) ?? byAgentId.get(ref.id);
		if (!node) {
			const parentNode = ref.parentId ? (nodes.get(ref.parentId) ?? byAgentId.get(ref.parentId)) : undefined;
			const parentId = parentNode?.id ?? MAIN_AGENT_ID;
			const id = parentId === MAIN_AGENT_ID ? ref.id : `${parentId}/${ref.id}`;
			node = ensureNode({
				id,
				parentId,
				...(ref.displayName ? { label: ref.displayName } : {}),
				kind: kindOf(undefined, undefined, ref.id),
				spawnTime: ref.createdAt,
				lastActivity: ref.lastActivity,
				status: ref.status,
				spawnVia: "lineage",
			});
			indexByAgentId();
		}
		node.status = ref.status;
		if (ref.displayName && (node.label === node.agentId || !node.label)) node.label = ref.displayName;
		node.spawnTime = Math.min(node.spawnTime, ref.createdAt);
		node.lastActivity = Math.max(node.lastActivity, ref.lastActivity, node.spawnTime);
	}

	// 4. Spawn edges: parent → child, appearing when the child spawns.
	const edges: FamilyEdge[] = [];
	for (const node of nodes.values()) {
		if (!node.parentId || !nodes.has(node.parentId)) continue;
		const record = spawnRecords.get(node.id);
		edges.push({
			id: `spawn:${node.parentId}->${node.id}`,
			kind: "spawn",
			from: node.parentId,
			to: node.id,
			time: node.spawnTime,
			via: node.spawnVia ?? record?.via ?? "lineage",
		});
	}

	// 5. Message edges: sender → recipient, from entries persisted in the recipient transcript.
	const messages: FamilyEdge[] = [];
	const seenMessages = new Set<string>();
	for (const scan of sortedScans) {
		const recipientId = scan.key === "" ? MAIN_AGENT_ID : scan.key;
		const recipient = nodes.get(recipientId);
		if (!recipient) continue;
		for (const record of scan.messages) {
			const sender =
				record.from === MAIN_AGENT_ID
					? nodes.get(MAIN_AGENT_ID)
					: (nodes.get(record.from) ?? byAgentId.get(record.from));
			if (!sender || sender.id === recipient.id) continue;
			const dedupe = `${sender.id}\0${recipient.id}\0${record.time}\0${record.via}`;
			if (seenMessages.has(dedupe)) continue;
			seenMessages.add(dedupe);
			messages.push({
				id: `msg:${sender.id}->${recipient.id}@${record.time}`,
				kind: "message",
				from: sender.id,
				to: recipient.id,
				time: record.time,
				via: record.via,
				...(record.excerpt ? { excerpt: record.excerpt } : {}),
			});
			recipient.lastActivity = Math.max(recipient.lastActivity, record.time);
			sender.lastActivity = Math.max(sender.lastActivity, record.time);
		}
	}
	edges.push(...messages);

	// 6. Timeline: spawns, messages and end-of-activity, ordered by time.
	const rank: Record<FamilyEventKind, number> = { spawn: 0, message: 1, end: 2 };
	const events: FamilyEvent[] = [];
	for (const node of nodes.values()) {
		events.push({ time: node.spawnTime, kind: "spawn", nodeId: node.id });
		if (node.lastActivity > node.spawnTime) {
			events.push({ time: node.lastActivity, kind: "end", nodeId: node.id });
		}
	}
	for (const edge of messages) events.push({ time: edge.time, kind: "message", edgeId: edge.id });
	events.sort((a, b) => a.time - b.time || rank[a.kind] - rank[b.kind]);

	const times = events.map(event => event.time);
	const minTime = times.length > 0 ? Math.min(...times) : 0;
	const maxTime = times.length > 0 ? Math.max(...times) : 0;

	const nodeList = [...nodes.values()].sort((a, b) => a.spawnTime - b.spawnTime || a.id.localeCompare(b.id));
	return { nodes: nodeList, edges, events, minTime, maxTime, timeline: buildFamilyTimeline({ events }) };
}

/** What the graph shows at time `t`. */
export interface FamilyCursorState {
	/** Nodes spawned at or before `t`. */
	nodes: ReadonlySet<string>;
	/** Visible nodes whose activity ended at or before `t` (drawn dimmed). */
	ended: ReadonlySet<string>;
	/** Edges whose time passed and whose endpoints both exist at `t`. */
	edges: ReadonlySet<string>;
}

/** Live agents never read as finished: their last activity trails their present. Only closed-out statuses dim. */
const OPEN_STATUSES: ReadonlySet<FamilyNodeStatus> = new Set(["running", "idle", "parked", "pending"]);

/** The graph state at time `t` (epoch ms): future nodes and edges are hidden, ended nodes dimmed. */
export function familyStateAt(graph: FamilyGraph, t: number): FamilyCursorState {
	const nodes = new Set<string>();
	const ended = new Set<string>();
	for (const node of graph.nodes) {
		if (node.spawnTime > t) continue;
		nodes.add(node.id);
		if (!OPEN_STATUSES.has(node.status) && node.lastActivity <= t && node.lastActivity > node.spawnTime) {
			ended.add(node.id);
		}
	}
	const edges = new Set<string>();
	for (const edge of graph.edges) {
		if (edge.time > t) continue;
		if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
		edges.add(edge.id);
	}
	return { nodes, ended, edges };
}

// ── Compressed timeline ─────────────────────────────────────────────────────
//
// The wall-clock axis of a session family is dominated by idle stretches (the
// files span days, the work spans minutes), so the horizontal axis is built
// from ACTIVE time only: consecutive events less than a gap threshold apart
// keep their real spacing, longer stretches collapse to a marker sliver. All
// positions below are "axis ms" — active time plus a fixed sliver per gap —
// and map back to epoch ms through the active segments.

/** Idle gaps longer than this (between consecutive events) are compressed off the axis. Default: 2 minutes. */
export const FAMILY_IDLE_GAP_MS = 120_000;

/** Axis width reserved for each collapsed idle gap: a marker sliver, not real time. */
export const FAMILY_GAP_SLIVER_MS = 1_000;

/** Narrowest zoom window (axis ms) the window helpers clamp to. */
export const FAMILY_MIN_WINDOW_SPAN = 100;

/** Ticks are kept at least this many characters apart. */
const FAMILY_TICK_MIN_CHARS = 8;

/** Candidate tick steps in axis ms, coarse → fine. */
const FAMILY_TICK_STEPS: readonly number[] = [
	50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000,
	3_600_000, 7_200_000, 21_600_000, 43_200_000, 86_400_000,
];

/** A run of back-to-back activity, kept 1:1 on the compressed axis. */
export interface FamilyActiveSegment {
	/** Epoch ms of the first event in the run. */
	from: number;
	/** Epoch ms of the last event in the run. */
	to: number;
	/** Axis position of `from`. */
	outFrom: number;
	/** Axis position of `to`. */
	outTo: number;
}

/** An idle stretch that was collapsed to a sliver on the compressed axis. */
export interface FamilyIdleGap {
	/** Epoch ms where the idle stretch begins (the last event before it). */
	from: number;
	/** Epoch ms where it ends (the next event). */
	to: number;
	/** Axis position where the gap sliver starts. */
	at: number;
}

/** The compressed timeline derived from a graph's events. */
export interface FamilyTimeline {
	/** Activity runs in epoch order; axis positions are contiguous. */
	segments: readonly FamilyActiveSegment[];
	/** Collapsed idle stretches between segments, in axis order. */
	gaps: readonly FamilyIdleGap[];
	/** First epoch time on the axis (the first event). */
	minTime: number;
	/** Last epoch time on the axis: the last real event/activity — never extends to `now`. */
	maxTime: number;
	/** Total axis span in ms: active time plus one {@link FamilyTimeline.gapSliverMs} per gap. */
	span: number;
	/** The gap threshold this timeline was built with. */
	gapThresholdMs: number;
	/** The gap-sliver width this timeline was built with. */
	gapSliverMs: number;
}

export interface FamilyTimelineOptions {
	/** Idle gaps longer than this are compressed (default {@link FAMILY_IDLE_GAP_MS}). */
	gapThresholdMs?: number;
	/** Axis width of each collapsed gap (default {@link FAMILY_GAP_SLIVER_MS}). */
	gapSliverMs?: number;
}

function clampTo(value: number, lo: number, hi: number): number {
	return value < lo ? lo : value > hi ? hi : value;
}

/** Index of the last segment whose key position is `<= value` (`segments` must be sorted). */
function lastSegmentAtOrBefore(
	segments: readonly FamilyActiveSegment[],
	value: number,
	key: (segment: FamilyActiveSegment) => number,
): number {
	let lo = 0;
	let hi = segments.length - 1;
	let best = 0;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (key(segments[mid]!) <= value) {
			best = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return best;
}

/**
 * Build the compressed timeline from a graph's events (or any
 * `{ events }`): events closer than `gapThresholdMs` share a segment, longer
 * stretches collapse into a {@link FamilyIdleGap} sliver. The axis ends at the
 * last event — it never extends to `now`, so an idle family holds still.
 */
export function buildFamilyTimeline(
	graph: Pick<FamilyGraph, "events">,
	options: FamilyTimelineOptions = {},
): FamilyTimeline {
	const gapThresholdMs = options.gapThresholdMs ?? FAMILY_IDLE_GAP_MS;
	const gapSliverMs = options.gapSliverMs ?? FAMILY_GAP_SLIVER_MS;
	const times = graph.events.map(event => event.time).sort((a, b) => a - b);
	if (times.length === 0) {
		return { segments: [], gaps: [], minTime: 0, maxTime: 0, span: 0, gapThresholdMs, gapSliverMs };
	}
	const segments: FamilyActiveSegment[] = [];
	const gaps: FamilyIdleGap[] = [];
	let out = 0;
	let runFrom = times[0]!;
	let prev = times[0]!;
	for (let i = 1; i < times.length; i++) {
		const t = times[i]!;
		if (t - prev > gapThresholdMs) {
			segments.push({ from: runFrom, to: prev, outFrom: out, outTo: out + (prev - runFrom) });
			out += prev - runFrom;
			gaps.push({ from: prev, to: t, at: out });
			out += gapSliverMs;
			runFrom = t;
		}
		prev = t;
	}
	segments.push({ from: runFrom, to: prev, outFrom: out, outTo: out + (prev - runFrom) });
	out += prev - runFrom;
	return { segments, gaps, minTime: times[0]!, maxTime: prev, span: out, gapThresholdMs, gapSliverMs };
}

/**
 * Map epoch ms → axis position on the compressed timeline. Times inside an
 * idle gap resolve to the sliver's start (the last event before the gap);
 * outside the axis they clamp to the ends.
 */
export function familyTimelineAtEpoch(timeline: FamilyTimeline, t: number): number {
	const { segments } = timeline;
	if (segments.length === 0) return 0;
	const clamped = clampTo(t, timeline.minTime, timeline.maxTime);
	const segment = segments[lastSegmentAtOrBefore(segments, clamped, segment => segment.from)]!;
	return clamped <= segment.to ? segment.outFrom + (clamped - segment.from) : segment.outTo;
}

/**
 * Map an axis position → epoch ms. Positions inside a gap sliver snap forward
 * to the first event after the gap; positions outside the axis clamp to `[0,
 * span]`.
 */
export function familyEpochAtTimeline(timeline: FamilyTimeline, x: number): number {
	const { segments, span } = timeline;
	if (segments.length === 0) return timeline.minTime;
	const clamped = clampTo(x, 0, span);
	const index = lastSegmentAtOrBefore(segments, clamped, segment => segment.outFrom);
	const segment = segments[index]!;
	if (clamped <= segment.outTo) return segment.from + (clamped - segment.outFrom);
	return segments[index + 1]?.from ?? segment.to;
}

/** One ruler tick of the compressed timeline. */
export interface FamilyTimelineTick {
	/** Axis position (ms). */
	x: number;
	/** Epoch ms the position maps to (gap slivers snap past the gap). */
	time: number;
	/** Short axis label: elapsed active time — `0.10s`, `00:05`, `1:02:03`. */
	label: string;
}

/**
 * Adaptive ticks for a character width: the step is chosen from a
 * seconds→minutes→hours ladder (down to 50 ms when zoomed in) so labels stay
 * at least 8 characters apart. Ticks are anchored at axis 0, so labels hold
 * steady while panning. Without a window the whole axis is ticked.
 */
export function familyTimelineTicks(
	timeline: FamilyTimeline,
	widthChars: number,
	window?: FamilyTimelineWindow,
): FamilyTimelineTick[] {
	if (timeline.segments.length === 0 || widthChars <= 0) return [];
	const win = (window ?? familyFullWindow(timeline)).clamp(timeline);
	const from = win.start;
	const to = win.start + win.span;
	if (to - from <= 0) return [];
	const slots = Math.max(1, Math.floor(widthChars / FAMILY_TICK_MIN_CHARS));
	const minStep = (to - from) / slots;
	let step = FAMILY_TICK_STEPS[FAMILY_TICK_STEPS.length - 1]!;
	for (const candidate of FAMILY_TICK_STEPS) {
		if (candidate >= minStep) {
			step = candidate;
			break;
		}
	}
	const ticks: FamilyTimelineTick[] = [];
	for (let i = Math.ceil(from / step); i * step <= to + 0.5; i++) {
		const x = i * step;
		ticks.push({ x, time: familyEpochAtTimeline(timeline, x), label: formatTimelineTickLabel(x, step) });
	}
	return ticks;
}

function formatTimelineTickLabel(x: number, step: number): string {
	if (step < 1_000) return `${(x / 1_000).toFixed(2)}s`;
	// Hour-step axes always show hours, so `0:00:00` lines up with `1:00:00`.
	return clockString(x, step >= 3_600_000);
}

/**
 * A zoom/pan viewport over the compressed axis, in axis ms. All helpers are
 * immutable — they return new windows — and clamp to the timeline (span within
 * `[FAMILY_MIN_WINDOW_SPAN, timeline.span]`, start within the axis), so zooming
 * out past the end or panning off either edge stops at the axis.
 */
export class FamilyTimelineWindow {
	constructor(
		/** Axis position of the window's left edge. */
		readonly start: number,
		/** Window length in axis ms. */
		readonly span: number,
	) {}

	/** Right edge (`start + span`). */
	get end(): number {
		return this.start + this.span;
	}

	/** Midpoint of the window. */
	get center(): number {
		return this.start + this.span / 2;
	}

	/**
	 * Zoom around a focus point: `factor > 1` zooms in (narrower window),
	 * `factor < 1` zooms out. `focus` (0 = left edge, 1 = right, default 0.5)
	 * is the window point kept anchored. Non-positive/non-finite factors are
	 * ignored.
	 */
	zoom(timeline: FamilyTimeline, factor: number, focus = 0.5): FamilyTimelineWindow {
		if (!Number.isFinite(factor) || factor <= 0) return this.clamp(timeline);
		const axis = timeline.span > 0 ? timeline.span : 0;
		const nextSpan = clampTo(this.span / factor, Math.min(FAMILY_MIN_WINDOW_SPAN, axis), axis);
		const anchor = this.start + this.span * focus;
		return new FamilyTimelineWindow(anchor - nextSpan * focus, nextSpan).clamp(timeline);
	}

	/** Shift the window by `delta` axis ms (positive = right), clamped to the axis. */
	pan(timeline: FamilyTimeline, delta: number): FamilyTimelineWindow {
		return new FamilyTimelineWindow(this.start + delta, this.span).clamp(timeline);
	}

	/** Constrain this window to the timeline: span at least `FAMILY_MIN_WINDOW_SPAN` (capped by the axis), start within `[0, span]`. */
	clamp(timeline: FamilyTimeline): FamilyTimelineWindow {
		const axis = timeline.span;
		const span = clampTo(this.span, Math.min(FAMILY_MIN_WINDOW_SPAN, axis), axis);
		const start = clampTo(this.start, 0, Math.max(0, axis - span));
		return new FamilyTimelineWindow(start, span);
	}
}

/** The whole axis in view. */
export function familyFullWindow(timeline: FamilyTimeline): FamilyTimelineWindow {
	return new FamilyTimelineWindow(0, timeline.span);
}

/**
 * The graph state at an axis position (the compressed-timeline cursor):
 * resolves the position to epoch ms through the timeline's active segments —
 * gap slivers snap past the gap — then applies {@link familyStateAt} (future
 * nodes hidden, ended nodes dimmed, messages at send time). Defaults to the
 * graph's own timeline.
 */
export function familyStateAtTimeline(
	graph: FamilyGraph,
	x: number,
	timeline: FamilyTimeline = graph.timeline,
): FamilyCursorState {
	return familyStateAt(graph, familyEpochAtTimeline(timeline, x));
}

function clockString(ms: number, forceHours: boolean): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const seconds = total % 60;
	const minutes = Math.floor(total / 60) % 60;
	const hours = Math.floor(total / 3600);
	const mm = String(minutes).padStart(2, "0");
	const ss = String(seconds).padStart(2, "0");
	return hours > 0 || forceHours ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Elapsed time as `mm:ss` (or `h:mm:ss` past an hour). */
export function formatFamilyClock(ms: number): string {
	return clockString(ms, false);
}

export { excerptOf as familyExcerpt };
