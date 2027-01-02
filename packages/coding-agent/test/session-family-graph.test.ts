/**
 * The `/graph` family model: builds nodes and edges from synthetic transcript
 * scans (spawn records, IRC messages, lineage) and answers the graph state at
 * a replay time — future nodes hidden, finished nodes dimmed, messages
 * appearing at their send time.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	loadFamilyGraph,
	scanFamilyTranscripts,
	scanTranscriptFile,
} from "../src/modes/view-model/overlays/session-family-scan";
import {
	buildFamilyGraph,
	buildFamilyTimeline,
	FAMILY_GAP_SLIVER_MS,
	FamilyTimelineWindow,
	familyEpochAtTimeline,
	familyFullWindow,
	familyStateAt,
	familyStateAtTimeline,
	familyTimelineAtEpoch,
	familyTimelineTicks,
	formatFamilyClock,
	type FamilyTranscriptScan,
} from "../src/modes/view-model/overlays/session-family-graph";
import { layoutRows } from "../src/ui/overlays/pickers/family-graph-layout";

const T0 = Date.parse("2027-01-02T10:00:00.000Z");

function scan(overrides: Partial<FamilyTranscriptScan> = {}): FamilyTranscriptScan {
	return {
		key: "",
		parentKey: null,
		spawns: [],
		messages: [],
		...overrides,
	};
}

describe("buildFamilyGraph", () => {
	it("builds the main node from a lone root scan", () => {
		const graph = buildFamilyGraph([scan({ timestamp: T0, lastActivity: T0 + 5_000 })]);
		expect(graph.nodes).toHaveLength(1);
		expect(graph.nodes[0]!.id).toBe("Main");
		expect(graph.nodes[0]!.kind).toBe("main");
		expect(graph.nodes[0]!.spawnTime).toBe(T0);
		expect(graph.nodes[0]!.lastActivity).toBe(T0 + 5_000);
		expect(graph.edges).toHaveLength(0);
		expect(graph.events.map(event => event.kind)).toEqual(["spawn", "end"]);
	});

	it("links task children by lineage and records spawn records", () => {
		const graph = buildFamilyGraph([
			scan({
				timestamp: T0,
				lastActivity: T0 + 60_000,
				spawns: [{ childId: "Scout", time: T0 + 1_000, via: "task", label: "Scout" }],
			}),
			scan({
				key: "Scout",
				parentKey: null,
				forkTrigger: "task",
				timestamp: T0 + 1_500,
				lastActivity: T0 + 30_000,
			}),
		]);
		expect(graph.nodes.map(node => node.id).sort()).toEqual(["Main", "Scout"]);
		const scout = graph.nodes.find(node => node.id === "Scout")!;
		// The spawn record (when the parent launched it) beats the child's own header time.
		expect(scout.spawnTime).toBe(T0 + 1_000);
		expect(scout.kind).toBe("task");
		expect(scout.parentId).toBe("Main");
		const spawnEdge = graph.edges.find(edge => edge.kind === "spawn");
		expect(spawnEdge).toMatchObject({ from: "Main", to: "Scout", time: T0 + 1_000, via: "task" });
	});

	it("nests grandchildren under their parent key", () => {
		const graph = buildFamilyGraph([
			scan({ timestamp: T0 }),
			scan({ key: "ToolAsk", parentKey: null, forkTrigger: "task", timestamp: T0 + 10 }),
			scan({ key: "ToolAsk/Helper", parentKey: "ToolAsk", forkTrigger: "task", timestamp: T0 + 20 }),
		]);
		const helper = graph.nodes.find(node => node.id === "ToolAsk/Helper")!;
		expect(helper.parentId).toBe("ToolAsk");
		expect(helper.agentId).toBe("Helper");
	});

	it("creates pending nodes for spawns whose transcript never appeared", () => {
		const graph = buildFamilyGraph([
			scan({ timestamp: T0, spawns: [{ childId: "Async", time: T0 + 5, via: "task", summary: "scan the tree" }] }),
		]);
		const pending = graph.nodes.find(node => node.agentId === "Async")!;
		expect(pending.status).toBe("pending");
		expect(pending.parentId).toBe("Main");
		expect(pending.summary).toBe("scan the tree");
	});

	it("turns messages into sender→recipient edges and orders the timeline", () => {
		const graph = buildFamilyGraph([
			scan({
				timestamp: T0,
				lastActivity: T0 + 40_000,
				messages: [
					{ from: "Helper", time: T0 + 20_000, via: "irc", excerpt: "found it" },
					{ from: "Ghost", time: T0 + 21_000, via: "irc", excerpt: "nobody home" },
				],
			}),
			scan({ key: "Helper", parentKey: null, forkTrigger: "task", timestamp: T0 + 10, lastActivity: T0 + 30_000 }),
		]);
		// Unknown senders ("Ghost") produce no edge.
		expect(graph.edges.filter(edge => edge.kind === "message")).toHaveLength(1);
		const message = graph.edges.find(edge => edge.kind === "message")!;
		expect(message).toMatchObject({ from: "Helper", to: "Main", time: T0 + 20_000 });
		expect(message.excerpt).toBe("found it");
		// Spawns first, then messages, then end-of-activity.
		expect(graph.events.map(event => event.kind)).toEqual(["spawn", "spawn", "message", "end", "end"]);
		expect(graph.events.map(event => event.time)).toEqual([T0, T0 + 10, T0 + 20_000, T0 + 30_000, T0 + 40_000]);
		expect(graph.minTime).toBe(T0);
		expect(graph.maxTime).toBe(T0 + 40_000);
	});

	it("marks vibe spawns and advisor transcripts with their own kinds", () => {
		const graph = buildFamilyGraph([
			scan({
				timestamp: T0,
				spawns: [{ childId: "worker1", time: T0 + 5, via: "vibe", label: "fast" }],
			}),
			scan({ key: "__advisor.reviewer", parentKey: null, timestamp: T0 + 6 }),
		]);
		const vibe = graph.nodes.find(node => node.agentId === "worker1")!;
		expect(vibe.kind).toBe("vibe");
		const advisor = graph.nodes.find(node => node.agentId === "__advisor.reviewer")!;
		expect(advisor.kind).toBe("advisor");
	});

	it("lets live registry refs set status and add unseen agents", () => {
		const graph = buildFamilyGraph(
			[scan({ timestamp: T0, lastActivity: T0 + 10 })],
			[
				{
					id: "Live",
					parentId: "Main",
					status: "running",
					createdAt: T0 + 100,
					lastActivity: T0 + 200,
					displayName: "Live agent",
				},
			],
		);
		const live = graph.nodes.find(node => node.agentId === "Live")!;
		expect(live.status).toBe("running");
		expect(live.parentId).toBe("Main");
		expect(live.label).toBe("Live agent");
	});
});

describe("familyStateAt", () => {
	const graph = buildFamilyGraph([
		scan({
			timestamp: T0,
			lastActivity: T0 + 40_000,
			spawns: [{ childId: "Scout", time: T0 + 1_000, via: "task" }],
			messages: [{ from: "Scout", time: T0 + 20_000, via: "irc", excerpt: "done soon" }],
		}),
		scan({ key: "Scout", parentKey: null, forkTrigger: "task", timestamp: T0 + 1_000, lastActivity: T0 + 30_000 }),
	]);
	const mainId = "Main";
	const scoutId = "Scout";

	it("shows nothing before the first spawn", () => {
		const state = familyStateAt(graph, T0 - 1);
		expect(state.nodes.size).toBe(0);
		expect(state.edges.size).toBe(0);
	});

	it("hides future nodes and their edges at the root's spawn time", () => {
		const state = familyStateAt(graph, T0 + 500);
		expect([...state.nodes]).toEqual([mainId]);
		expect(state.edges.size).toBe(0);
		expect(state.ended.has(mainId)).toBe(false);
	});

	it("reveals a node at its spawn time and dims it after its last activity", () => {
		const atSpawn = familyStateAt(graph, T0 + 1_000);
		expect(atSpawn.nodes.has(scoutId)).toBe(true);
		expect(atSpawn.edges.has(`spawn:${mainId}->${scoutId}`)).toBe(true);
		expect(atSpawn.ended.has(scoutId)).toBe(false);

		const afterEnd = familyStateAt(graph, T0 + 30_000);
		expect(afterEnd.ended.has(scoutId)).toBe(true);
	});

	it("shows a message only from its send time and only with both endpoints", () => {
		const before = familyStateAt(graph, T0 + 19_999);
		expect(before.edges.has(`msg:${scoutId}->${mainId}@${T0 + 20_000}`)).toBe(false);
		const after = familyStateAt(graph, T0 + 20_000);
		expect(after.edges.has(`msg:${scoutId}->${mainId}@${T0 + 20_000}`)).toBe(true);
	});

	it("never dims live agents regardless of the cursor", () => {
		const liveGraph = buildFamilyGraph(
			[scan({ timestamp: T0 })],
			[{ id: "Live", parentId: "Main", status: "running", createdAt: T0 + 1, lastActivity: T0 + 2 }],
		);
		const state = familyStateAt(liveGraph, T0 + 3_600_000);
		expect(state.ended.has("Live")).toBe(false);
	});
});

describe("buildFamilyTimeline", () => {
	// Main spawns Scout an hour later; Scout works for ten seconds.
	const graph = buildFamilyGraph([
		scan({
			timestamp: T0,
			spawns: [{ childId: "Scout", time: T0 + 3_600_000, via: "task" }],
		}),
		scan({
			key: "Scout",
			parentKey: null,
			forkTrigger: "task",
			timestamp: T0 + 3_600_000,
			lastActivity: T0 + 3_610_000,
		}),
	]);
	const timeline = graph.timeline;
	const hour = 3_600_000;

	it("collapses an idle hour to a marker sliver instead of an hour of axis", () => {
		expect(graph.events.map(event => event.time)).toEqual([T0, T0 + hour, T0 + hour + 10_000]);
		expect(timeline.segments).toEqual([
			{ from: T0, to: T0, outFrom: 0, outTo: 0 },
			{
				from: T0 + hour,
				to: T0 + hour + 10_000,
				outFrom: FAMILY_GAP_SLIVER_MS,
				outTo: FAMILY_GAP_SLIVER_MS + 10_000,
			},
		]);
		expect(timeline.gaps).toEqual([{ from: T0, to: T0 + hour, at: 0 }]);
		expect(timeline.gaps[0]!.to - timeline.gaps[0]!.from).toBe(hour);
		expect(timeline.span).toBe(FAMILY_GAP_SLIVER_MS + 10_000);
		expect(timeline.span).toBeLessThan(60_000);
		expect(graph.timeline).toEqual(buildFamilyTimeline(graph));
	});

	it("ends the axis at the last event and never extends to now", () => {
		const idle = buildFamilyGraph(
			[scan({ timestamp: T0, lastActivity: T0 + 5_000 })],
			[{ id: "Live", parentId: "Main", status: "running", createdAt: T0 + 6_000, lastActivity: T0 + 7_000 }],
		);
		expect(idle.timeline.maxTime).toBe(T0 + 7_000);
		expect(idle.timeline.maxTime).toBe(idle.maxTime);
		expect(idle.timeline.span).toBe(7_000);
		expect(idle.timeline.segments).toEqual([{ from: T0, to: T0 + 7_000, outFrom: 0, outTo: 7_000 }]);
	});

	it("honors a custom gap threshold and sliver width", () => {
		const events = { events: [0, 5_000, 10_000].map(time => ({ time, kind: "spawn" as const })) };
		const compressed = buildFamilyTimeline(events, { gapThresholdMs: 1_000, gapSliverMs: 250 });
		expect(compressed.gaps).toHaveLength(2);
		expect(compressed.segments).toHaveLength(3);
		expect(compressed.span).toBe(500);
		expect(compressed.gapSliverMs).toBe(250);

		const loose = buildFamilyTimeline(events, { gapThresholdMs: 60_000 });
		expect(loose.gaps).toHaveLength(0);
		expect(loose.span).toBe(10_000);
	});

	it("handles an empty graph", () => {
		const empty = buildFamilyGraph([]);
		expect(empty.timeline.span).toBe(0);
		expect(empty.timeline.segments).toHaveLength(0);
		expect(familyTimelineTicks(empty.timeline, 40)).toEqual([]);
		expect(familyFullWindow(empty.timeline).clamp(empty.timeline)).toMatchObject({ start: 0, span: 0 });
	});

	it("maps between epoch time and the compressed axis across gaps", () => {
		expect(familyTimelineAtEpoch(timeline, T0)).toBe(0);
		// Times inside the idle stretch sit at the sliver start; the next event
		// maps to the start of the post-gap segment.
		expect(familyTimelineAtEpoch(timeline, T0 + hour - 1)).toBe(0);
		expect(familyTimelineAtEpoch(timeline, T0 + hour)).toBe(FAMILY_GAP_SLIVER_MS);
		expect(familyTimelineAtEpoch(timeline, T0 + hour + 5_000)).toBe(FAMILY_GAP_SLIVER_MS + 5_000);
		expect(familyTimelineAtEpoch(timeline, T0 - 50_000)).toBe(0);
		expect(familyTimelineAtEpoch(timeline, T0 + 99 * hour)).toBe(timeline.span);

		expect(familyEpochAtTimeline(timeline, 0)).toBe(T0);
		expect(familyEpochAtTimeline(timeline, FAMILY_GAP_SLIVER_MS + 5_000)).toBe(T0 + hour + 5_000);
		// Positions inside the gap sliver snap forward to the next activity.
		expect(familyEpochAtTimeline(timeline, 500)).toBe(T0 + hour);
		expect(familyEpochAtTimeline(timeline, -100)).toBe(T0);
		expect(familyEpochAtTimeline(timeline, 999_999)).toBe(T0 + hour + 10_000);

		for (const t of [T0 + hour, T0 + hour + 1, T0 + hour + 4_321, T0 + hour + 10_000]) {
			expect(familyEpochAtTimeline(timeline, familyTimelineAtEpoch(timeline, t))).toBe(t);
		}
	});
});

describe("familyTimelineTicks", () => {
	it("picks seconds for a compressed span and minutes/hours for long active spans", () => {
		const graph = buildFamilyGraph([
			scan({
				timestamp: T0,
				spawns: [{ childId: "Scout", time: T0 + 3_600_000, via: "task" }],
			}),
			scan({
				key: "Scout",
				parentKey: null,
				forkTrigger: "task",
				timestamp: T0 + 3_600_000,
				lastActivity: T0 + 3_610_000,
			}),
		]);
		const ticks = familyTimelineTicks(graph.timeline, 40);
		expect(ticks.map(tick => tick.x)).toEqual([0, 5_000, 10_000]);
		expect(ticks.map(tick => tick.label)).toEqual(["00:00", "00:05", "00:10"]);
		// Tick 5000 is 4s into the post-gap segment.
		expect(ticks[1]!.time).toBe(T0 + 3_604_000);

		const wide = familyTimelineTicks(graph.timeline, 120);
		expect(wide.map(tick => tick.x)).toEqual([
			0, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 8_000, 9_000, 10_000, 11_000,
		]);
		expect(wide[1]!.label).toBe("00:01");

		const minutes = buildFamilyTimeline(
			{ events: [0, 600_000, 1_200_000].map(time => ({ time, kind: "spawn" as const })) },
			{ gapThresholdMs: 3_600_000 },
		);
		expect(familyTimelineTicks(minutes, 40).map(tick => tick.label)).toEqual([
			"00:00",
			"05:00",
			"10:00",
			"15:00",
			"20:00",
		]);

		const hours = buildFamilyTimeline(
			{ events: [0, 7_200_000, 14_400_000].map(time => ({ time, kind: "spawn" as const })) },
			{ gapThresholdMs: 10 * 3_600_000 },
		);
		expect(familyTimelineTicks(hours, 40).map(tick => tick.label)).toEqual([
			"0:00:00",
			"1:00:00",
			"2:00:00",
			"3:00:00",
			"4:00:00",
		]);
	});

	it("produces sub-second ticks when zoomed in", () => {
		const timeline = buildFamilyTimeline({ events: [0, 10_000].map(time => ({ time, kind: "spawn" as const })) });
		const window = new FamilyTimelineWindow(1_000, 500);
		const ticks = familyTimelineTicks(timeline, 40, window);
		expect(ticks.map(tick => tick.x)).toEqual([1_000, 1_100, 1_200, 1_300, 1_400, 1_500]);
		expect(ticks.map(tick => tick.label)).toEqual(["1.00s", "1.10s", "1.20s", "1.30s", "1.40s", "1.50s"]);
	});
});

describe("FamilyTimelineWindow", () => {
	const timeline = buildFamilyTimeline(
		{ events: [0, 5_000, 10_000].map(time => ({ time, kind: "spawn" as const })) },
		{ gapThresholdMs: 60_000 },
	);

	it("zooms around the focus point and keeps the axis in view when zooming out", () => {
		const full = familyFullWindow(timeline);
		expect(full).toMatchObject({ start: 0, span: 10_000, end: 10_000, center: 5_000 });

		const centered = full.zoom(timeline, 2);
		expect(centered).toMatchObject({ start: 2_500, span: 5_000, center: 5_000 });

		const left = full.zoom(timeline, 2, 0);
		expect(left).toMatchObject({ start: 0, span: 5_000 });

		const out = full.zoom(timeline, 0.5);
		expect(out).toMatchObject({ start: 0, span: 10_000 });

		const deep = full.zoom(timeline, 1e9);
		expect(deep.span).toBe(100);
		expect(deep.center).toBe(5_000);
	});

	it("pans and clamps to the axis", () => {
		const zoomed = familyFullWindow(timeline).zoom(timeline, 2);
		expect(zoomed.pan(timeline, 100)).toMatchObject({ start: 2_600, span: 5_000 });
		expect(zoomed.pan(timeline, 100_000)).toMatchObject({ start: 5_000, span: 5_000 });
		expect(zoomed.pan(timeline, -100_000)).toMatchObject({ start: 0, span: 5_000 });

		expect(new FamilyTimelineWindow(-500, 99_999).clamp(timeline)).toMatchObject({ start: 0, span: 10_000 });
		expect(new FamilyTimelineWindow(20_000, 10).clamp(timeline)).toMatchObject({ start: 9_900, span: 100 });
	});
});

describe("familyStateAtTimeline", () => {
	// Main spawns Scout after an idle hour; Scout messages at +2s and finishes at +10s.
	const graph = buildFamilyGraph([
		scan({
			timestamp: T0,
			spawns: [{ childId: "Scout", time: T0 + 3_600_000, via: "task" }],
			messages: [{ from: "Scout", time: T0 + 3_602_000, via: "irc", excerpt: "found it" }],
		}),
		scan({
			key: "Scout",
			parentKey: null,
			forkTrigger: "task",
			timestamp: T0 + 3_600_000,
			lastActivity: T0 + 3_610_000,
		}),
	]);
	const hour = 3_600_000;
	const messageEdge = `msg:Scout->Main@${T0 + hour + 2_000}`;

	it("applies cursor state at the compressed position", () => {
		expect(graph.timeline.span).toBe(FAMILY_GAP_SLIVER_MS + 10_000);

		const start = familyStateAtTimeline(graph, 0);
		expect([...start.nodes]).toEqual(["Main"]);
		expect(start.edges.size).toBe(0);
		expect(start.ended.has("Main")).toBe(false);

		const spawned = familyStateAtTimeline(graph, FAMILY_GAP_SLIVER_MS);
		expect(spawned.nodes.has("Scout")).toBe(true);
		expect(spawned.edges.has("spawn:Main->Scout")).toBe(true);
		expect(spawned.edges.has(messageEdge)).toBe(false);

		const messaged = familyStateAtTimeline(graph, FAMILY_GAP_SLIVER_MS + 2_000);
		expect(messaged.edges.has(messageEdge)).toBe(true);
		// The root stays open (idle), so it never dims; Scout is still working.
		expect(messaged.ended.has("Main")).toBe(false);
		expect(messaged.ended.has("Scout")).toBe(false);

		const finished = familyStateAtTimeline(graph, graph.timeline.span);
		expect(finished.ended.has("Scout")).toBe(true);
	});

	it("snaps a cursor inside a gap sliver forward to the next activity", () => {
		const state = familyStateAtTimeline(graph, FAMILY_GAP_SLIVER_MS - 1);
		expect(state.nodes.has("Scout")).toBe(true);
		expect(state.edges.has(messageEdge)).toBe(false);
	});

	it("accepts a custom timeline for the same graph", () => {
		const uncompressed = buildFamilyTimeline(graph, { gapThresholdMs: 10 * hour });
		expect(uncompressed.gaps).toHaveLength(0);
		expect(uncompressed.span).toBe(hour + 10_000);
		const state = familyStateAtTimeline(graph, hour + 2_000, uncompressed);
		expect(state.edges.has(messageEdge)).toBe(true);
		expect(state.ended.has("Scout")).toBe(false);
	});
});

describe("formatFamilyClock", () => {
	it("formats under an hour as mm:ss and past it as h:mm:ss", () => {
		expect(formatFamilyClock(0)).toBe("00:00");
		expect(formatFamilyClock(65_000)).toBe("01:05");
		expect(formatFamilyClock(3_723_000)).toBe("1:02:03");
	});
});

// ── Scanner tolerance for missing transcripts ───────────────────────────────
//
// Session persistence is lazy: a fresh session's `getSessionFile()` names a
// path that does not exist until the first append, and child transcripts can
// vanish between directory listing and reading. `/graph` must never throw on
// either.

const tmpDirs: string[] = [];

afterEach(() => {
	while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

afterAll(() => {
	while (tmpDirs.length) {
		try {
			fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	}
});

function tmpSessionFile(name = "2027-01-02T10-00-00-000Z_00000000-0000-0000-0000-00000000000a.jsonl"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "family-graph-scan-"));
	tmpDirs.push(dir);
	return path.join(dir, name);
}

function writeTranscript(file: string, lines: string[]): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

describe("scanTranscriptFile", () => {
	it("resolves to an empty scan instead of throwing for a missing transcript", async () => {
		// Covers a not-yet-created session file and one deleted between listing
		// and reading: both reach this call with a path that does not exist.
		const scan = await scanTranscriptFile(path.join(os.tmpdir(), "family-graph-scan-missing", "gone.jsonl"));
		expect(scan.spawns).toEqual([]);
		expect(scan.messages).toEqual([]);
		expect(scan.timestamp).toBeUndefined();
		expect(scan.lastActivity).toBeUndefined();
	});
});

describe("loadFamilyGraph", () => {
	it("renders a single main node when the root transcript does not exist yet", async () => {
		const graph = await loadFamilyGraph(tmpSessionFile());
		expect(graph.nodes).toHaveLength(1);
		expect(graph.nodes[0]).toMatchObject({ id: "Main", kind: "main" });
	});
});

describe("scanFamilyTranscripts", () => {
	it("skips a child transcript that vanished between listing and scanning", async () => {
		const sessionFile = tmpSessionFile();
		writeTranscript(sessionFile, [
			JSON.stringify({ type: "session", id: "root-1", timestamp: "2027-01-02T10:00:00.000Z", title: "Root" }),
		]);
		// A child that is listed but yields no scan data at all (as a deleted
		// file does: no stat time, no lines). mtime epoch 0 makes an empty
		// transcript dataless the same way a vanished one is.
		const emptyChild = path.join(`${sessionFile.slice(0, -6)}`, "helper.jsonl");
		writeTranscript(emptyChild, []);
		fs.utimesSync(emptyChild, 0, 0);
		// A real sibling child must still be picked up.
		const liveChild = path.join(`${sessionFile.slice(0, -6)}`, "scout.jsonl");
		writeTranscript(liveChild, [
			JSON.stringify({ type: "session", id: "sub-1", timestamp: "2027-01-02T10:00:05.000Z" }),
		]);

		const scans = await scanFamilyTranscripts(sessionFile);
		expect(scans).toHaveLength(2);
		expect(scans[0]!.key).toBe("");
		expect(scans[1]!.key).toBe("scout");
	});
});

// ── Nested subagent families ────────────────────────────────────────────────
//
// A subagent's own spawn gets an allocated id nested under the parent's id
// (`Scout.Helper`), written to `<main-stem>/Scout/Scout.Helper.jsonl` with the
// slash key `Scout/Scout.Helper`. Its parent's transcript records the task call
// under the REQUESTED name (`Helper`) and the allocated id only in the task
// result (`details.progress[].id`, `details.async.jobId`). The graph must keep
// the grandchild at depth 2 under `Scout` and never invent a bare-name sibling.

describe("nested subagent families", () => {
	const at = (ms: number): string => new Date(T0 + ms).toISOString();
	const sessionHeader = (id: string, ms: number, parentSession?: string): string =>
		JSON.stringify({
			type: "session",
			id,
			timestamp: at(ms),
			...(parentSession ? { parentSession, forkTrigger: "task" } : {}),
		});
	const taskCall = (callId: string, requested: string, ms: number): string =>
		JSON.stringify({
			type: "message",
			timestamp: at(ms),
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: callId,
						name: "task",
						arguments: { tasks: [{ name: requested, agent: "task", task: `work for ${requested}` }] },
					},
				],
			},
		});
	const taskResult = (callId: string, allocated: string, ms: number): string =>
		JSON.stringify({
			type: "message",
			timestamp: at(ms),
			message: {
				role: "toolResult",
				toolCallId: callId,
				toolName: "task",
				details: {
					results: [],
					async: { state: "running", jobId: allocated, type: "task" },
					progress: [{ id: allocated, agent: "task", status: "pending", task: `work for ${allocated}` }],
				},
			},
		});

	it("resolves a nested spawn record to the allocated grandchild id and keeps depth 2", async () => {
		const sessionFile = tmpSessionFile();
		const artifactsDir = sessionFile.slice(0, -6);
		const scoutFile = path.join(artifactsDir, "Scout.jsonl");
		writeTranscript(sessionFile, [
			sessionHeader("root-1", 0),
			taskCall("call-main", "Scout", 1_000),
			taskResult("call-main", "Scout", 1_100),
		]);
		// The parent transcript requests the bare name "Helper"; the allocated id
		// (nested under "Scout") only arrives in the task result.
		writeTranscript(scoutFile, [
			sessionHeader("scout-1", 1_500, sessionFile),
			taskCall("call-scout", "Helper", 2_000),
			taskResult("call-scout", "Scout.Helper", 2_100),
		]);
		writeTranscript(path.join(artifactsDir, "Scout", "Scout.Helper.jsonl"), [
			sessionHeader("helper-1", 2_500, scoutFile),
		]);

		const graph = buildFamilyGraph(await scanFamilyTranscripts(sessionFile), []);
		// No phantom bare-name sibling for the requested name.
		expect(graph.nodes.map(node => node.id).sort()).toEqual(["Main", "Scout", "Scout/Scout.Helper"]);

		const scout = graph.nodes.find(node => node.id === "Scout")!;
		expect(scout).toMatchObject({ parentId: "Main", spawnVia: "task", spawnTime: T0 + 1_000 });
		const helper = graph.nodes.find(node => node.id === "Scout/Scout.Helper")!;
		expect(helper).toMatchObject({
			agentId: "Scout.Helper",
			parentId: "Scout",
			kind: "task",
			spawnVia: "task",
			spawnTime: T0 + 2_000,
			summary: "work for Scout.Helper",
		});
		const spawnEdge = graph.edges.find(edge => edge.to === "Scout/Scout.Helper")!;
		expect(spawnEdge).toMatchObject({ kind: "spawn", from: "Scout", via: "task", time: T0 + 2_000 });

		const state = familyStateAtTimeline(graph, graph.timeline.span);
		const rows = layoutRows(graph.nodes, state.nodes);
		expect(rows.map(row => [row.node.id, row.depth])).toEqual([
			["Main", 0],
			["Scout", 1],
			["Scout/Scout.Helper", 2],
		]);
	});

	it("resolves a bare requested child name to the grandchild transcript keyed by its allocated id", async () => {
		// A task call interrupted before its result lands leaves only the requested
		// name ("Helper") in the parent transcript, while the grandchild's transcript
		// sits under its allocated dotted id (Scout.Helper).
		const sessionFile = tmpSessionFile();
		const artifactsDir = sessionFile.slice(0, -6);
		const scoutFile = path.join(artifactsDir, "Scout.jsonl");
		writeTranscript(sessionFile, [
			sessionHeader("root-1", 0),
			taskCall("call-main", "Scout", 1_000),
			taskResult("call-main", "Scout", 1_100),
		]);
		writeTranscript(scoutFile, [
			sessionHeader("scout-1", 1_500, sessionFile),
			taskCall("call-scout", "Helper", 2_000),
		]);
		writeTranscript(path.join(artifactsDir, "Scout", "Scout.Helper.jsonl"), [
			sessionHeader("helper-1", 2_500, scoutFile),
		]);

		const graph = buildFamilyGraph(await scanFamilyTranscripts(sessionFile), []);
		expect(graph.nodes.map(node => node.id).sort()).toEqual(["Main", "Scout", "Scout/Scout.Helper"]);
		const helper = graph.nodes.find(node => node.id === "Scout/Scout.Helper")!;
		expect(helper).toMatchObject({
			parentId: "Scout",
			spawnVia: "task",
			spawnTime: T0 + 2_000,
			summary: "work for Helper",
		});
		expect(graph.edges.find(edge => edge.to === "Scout/Scout.Helper")).toMatchObject({
			kind: "spawn",
			from: "Scout",
			via: "task",
		});
	});
});
