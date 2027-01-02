/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/graph`: the current session family (main session, subagents, vibe workers,
 * advisors) as a node-link graph over a replay timeline. The timeline is the
 * compressed axis from the model (active time only, idle gaps collapsed to
 * labeled slivers); the playhead, zoom window and play state live here and
 * drive two renderers:
 *
 * - Tern (`nativeSupports("el") && nativeFeature("styles")`): `FamilyGraphNative`,
 *   `el` rows + a native slider timeline styled by `family-graph.css`.
 * - Everything else: the character-canvas rows (`renderGraph`/`renderTimeline`),
 *   with pointer scrub on the timeline where the terminal reports the mouse.
 *
 * Keys (both renderers): space play/pause, `←/→` scrub (about 1% of the view),
 * `Shift+←/→` 10x, `+`/`=` zoom in, `-` zoom out, `0` reset zoom, `[`/`]` pan,
 * `l` live, `s` speed (1x/10x/60x), `r` replay from the start, `Home`/`End`
 * jump, `Esc`/`q`/`Ctrl+C` close. Live mode holds the cursor at the last real
 * event (never extrapolated to now); new events extend it as they arrive.
 */
import {
	type Accessor,
	type JSXNode,
	type KeyEvent,
	nativeFeature,
	nativeSupports,
	onCleanup,
	signal,
} from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { selectKeyId } from "../../../config/keybindings/matchers";
import { type AgentRegistryApi, AgentRegistry } from "../../../registry/agent-registry";
import type { SessionObserverRegistry } from "../../../task/session-observer-registry";
import {
	FAMILY_MIN_WINDOW_SPAN,
	familyFullWindow,
	familyStateAtTimeline,
	familyTimelineAtEpoch,
	type FamilyCursorState,
	type FamilyGraph,
	FamilyTimelineWindow,
	formatFamilyClock,
} from "../../../modes/view-model/overlays/session-family-graph";
import { loadFamilyGraph } from "../../../modes/view-model/overlays/session-family-scan";
import { FamilyGraphNative } from "./family-graph-native";
import { layoutRows, statusGlyph } from "./family-graph-layout";

/** Playback speeds the `s` key cycles. */
const SPEEDS = [1, 10, 60] as const;
/** Rescan debounce after a registry/observer change, as in the Agent Hub. */
const RESCAN_DELAY_MS = 250;
/** Play loop and live-clock tick. */
const TICK_MS = 100;
/** Terminal columns per tree depth. */
const DEPTH_COLS = 4;

export interface FamilyGraphOverlayProps {
	readonly sessionFile: string;
	readonly sessionName?: string;
	readonly observers?: SessionObserverRegistry;
	readonly registry?: AgentRegistryApi;
	readonly terminalRows: () => number;
	readonly onDone: () => void;
}

/** The shared `/graph` state both renderers drive. Positions are axis ms of the compressed timeline. */
export interface FamilyGraphState {
	readonly graph: Accessor<FamilyGraph | undefined>;
	readonly loading: Accessor<boolean>;
	readonly error: Accessor<string | undefined>;
	readonly live: Accessor<boolean>;
	readonly playing: Accessor<boolean>;
	readonly speed: Accessor<number>;
	/** Cursor on the compressed axis (axis ms); live mode pins it to the axis end. */
	readonly cursor: Accessor<number>;
	/** Viewport over the compressed axis. */
	readonly window: Accessor<FamilyTimelineWindow>;
	readonly sessionName?: string;
	readonly terminalRows: () => number;
	/** Cursor position on the compressed axis: the axis end in live mode, the clamped cursor otherwise. */
	displayX(graph: FamilyGraph): number;
	/** The viewport clamped to the graph's timeline. */
	viewWindow(graph: FamilyGraph): FamilyTimelineWindow;
	/** Graph visibility at the display cursor. */
	cursorState(graph: FamilyGraph): FamilyCursorState;
	toggleLive(): void;
	togglePlay(): void;
	cycleSpeed(): void;
	restart(): void;
	goHome(): void;
	goEnd(): void;
	scrubTo(x: number): void;
	scrubBy(delta: number): void;
	zoomBy(factor: number): void;
	resetZoom(): void;
	panBy(fraction: number): void;
	action(act: string): void;
	onKey(key: KeyEvent): boolean;
}

function clamp(value: number, lo: number, hi: number): number {
	return value < lo ? lo : value > hi ? hi : value;
}

/** Build the reactive state machine `/graph` runs on: rescan, playback, cursor, zoom window and keys. */
export function createFamilyGraphState(props: FamilyGraphOverlayProps): FamilyGraphState {
	const registry = props.registry ?? AgentRegistry.global();
	const graph = signal<FamilyGraph | undefined>(undefined);
	const loading = signal(true);
	const error = signal<string | undefined>(undefined);
	const live = signal(true);
	const playing = signal(false);
	const speedIndex = signal(0);
	const cursor = signal(0);
	const viewport = signal<FamilyTimelineWindow>(new FamilyTimelineWindow(0, 0));
	let disposed = false;
	let rescanTimer: NodeJS.Timeout | undefined;

	const speed = (): number => SPEEDS[speedIndex()] ?? 1;
	const viewWindow = (g: FamilyGraph): FamilyTimelineWindow => viewport().clamp(g.timeline);
	const displayX = (g: FamilyGraph): number => {
		const span = g.timeline.span;
		return live() ? span : clamp(cursor(), 0, span);
	};
	const cursorState = (g: FamilyGraph): FamilyCursorState => familyStateAtTimeline(g, displayX(g));

	const applyWindow = (next: FamilyTimelineWindow): void => {
		const current = viewport();
		if (next.start !== current.start || next.span !== current.span) viewport.set(next);
	};
	/** In live mode the window follows the axis end (pinned to the right edge). */
	const followEnd = (g: FamilyGraph): void => {
		const timeline = g.timeline;
		const current = viewWindow(g);
		const start = Math.max(0, timeline.span - current.span);
		applyWindow(new FamilyTimelineWindow(start, current.span).clamp(timeline));
	};
	/** Pan the window the least distance that brings axis position `x` into view. */
	const reveal = (g: FamilyGraph, x: number): void => {
		const timeline = g.timeline;
		const current = viewWindow(g);
		if (x >= current.start && x <= current.end) return;
		const start = clamp(x - current.span / 2, 0, Math.max(0, timeline.span - current.span));
		applyWindow(new FamilyTimelineWindow(start, current.span).clamp(timeline));
	};

	const rescan = async (): Promise<void> => {
		try {
			const next = await loadFamilyGraph(props.sessionFile, { registry });
			if (disposed) return;
			const previous = graph.peek();
			const wasFull = previous !== undefined && viewport.peek().span >= previous.timeline.span - 1e-9;
			graph.set(next);
			if (previous === undefined || wasFull) viewport.set(familyFullWindow(next.timeline));
			else viewport.set(viewport.peek().clamp(next.timeline));
			if (live()) followEnd(next);
			error.set(undefined);
		} catch (err) {
			if (disposed) return;
			error.set(err instanceof Error ? err.message : String(err));
		} finally {
			if (!disposed) loading.set(false);
		}
	};
	const scheduleRescan = (): void => {
		if (rescanTimer) return;
		rescanTimer = setTimeout(() => {
			rescanTimer = undefined;
			if (disposed) return;
			void rescan();
		}, RESCAN_DELAY_MS);
		rescanTimer.unref?.();
	};

	const unsubscribers = [
		registry.onChange(scheduleRescan),
		...(props.observers ? [props.observers.onChange(scheduleRescan)] : []),
	];

	const tick = setInterval(() => {
		if (disposed) return;
		const g = graph();
		if (!g) return;
		if (live()) {
			// Live follows the last real event; new events extend the axis on rescan.
			const span = g.timeline.span;
			if (cursor() !== span) cursor.set(span);
			followEnd(g);
			return;
		}
		if (!playing()) return;
		const span = g.timeline.span;
		const next = cursor() + TICK_MS * speed();
		if (next >= span) {
			cursor.set(span);
			playing.set(false);
		} else {
			cursor.set(next);
			reveal(g, next);
		}
	}, TICK_MS);
	tick.unref?.();

	onCleanup(() => {
		disposed = true;
		for (const unsubscribe of unsubscribers) unsubscribe();
		clearInterval(tick);
		clearTimeout(rescanTimer);
	});
	void rescan();

	const toggleLive = (): void => {
		const g = graph();
		const next = !live();
		const x = g ? displayX(g) : 0;
		live.set(next);
		playing.set(false);
		cursor.set(next && g ? g.timeline.span : x);
		if (next && g) followEnd(g);
	};
	const togglePlay = (): void => {
		const g = graph();
		if (!g) return;
		if (live()) {
			live.set(false);
			cursor.set(g.timeline.span);
		}
		if (playing()) {
			playing.set(false);
			return;
		}
		if (cursor() >= g.timeline.span) {
			cursor.set(0);
			reveal(g, 0);
		}
		playing.set(true);
	};
	const cycleSpeed = (): void => {
		speedIndex.set((speedIndex() + 1) % SPEEDS.length);
	};
	const restart = (): void => {
		const g = graph();
		if (!g) return;
		live.set(false);
		cursor.set(0);
		reveal(g, 0);
		playing.set(true);
	};
	const goHome = (): void => {
		const g = graph();
		if (!g) return;
		live.set(false);
		playing.set(false);
		cursor.set(0);
		reveal(g, 0);
	};
	const goEnd = (): void => {
		const g = graph();
		if (!g) return;
		live.set(false);
		playing.set(false);
		cursor.set(g.timeline.span);
		reveal(g, g.timeline.span);
	};
	const scrubTo = (x: number): void => {
		const g = graph();
		if (!g) return;
		live.set(false);
		playing.set(false);
		const next = clamp(x, 0, g.timeline.span);
		cursor.set(next);
		reveal(g, next);
	};
	const scrubBy = (delta: number): void => {
		const g = graph();
		if (!g) return;
		scrubTo(displayX(g) + delta);
	};
	const zoomBy = (factor: number): void => {
		const g = graph();
		if (!g) return;
		const timeline = g.timeline;
		const current = viewWindow(g);
		const x = displayX(g);
		const focus = current.span > 0 ? clamp((x - current.start) / current.span, 0, 1) : 0.5;
		let next = current.zoom(timeline, factor, focus);
		if (live()) {
			// Live keeps the newest events in view: zoom around the axis end.
			next = new FamilyTimelineWindow(Math.max(0, timeline.span - next.span), next.span).clamp(timeline);
		}
		applyWindow(next);
	};
	const resetZoom = (): void => {
		const g = graph();
		if (!g) return;
		applyWindow(familyFullWindow(g.timeline));
	};
	const panBy = (fraction: number): void => {
		const g = graph();
		if (!g) return;
		const x = displayX(g);
		live.set(false);
		playing.set(false);
		const timeline = g.timeline;
		const current = viewWindow(g);
		const next = current.pan(timeline, current.span * fraction);
		applyWindow(next);
		cursor.set(clamp(x, next.start, next.end));
	};

	const action = (act: string): void => {
		switch (act) {
			case "play":
				togglePlay();
				break;
			case "live":
				toggleLive();
				break;
			case "speed":
				cycleSpeed();
				break;
			case "replay":
				restart();
				break;
			case "home":
				goHome();
				break;
			case "end":
				goEnd();
				break;
			case "zoom-in":
				zoomBy(2);
				break;
			case "zoom-out":
				zoomBy(0.5);
				break;
			case "zoom-fit":
				resetZoom();
				break;
			case "close":
				props.onDone();
				break;
		}
	};

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		const id = selectKeyId(key);
		if (id === "escape" || key.id === "q" || key.id === "ctrl+c") {
			props.onDone();
			return true;
		}
		if (key.id === "space") {
			togglePlay();
			return true;
		}
		const g = graph();
		if (!g) return true;
		const current = viewWindow(g);
		const step = Math.max(FAMILY_MIN_WINDOW_SPAN, Math.round(current.span / 100));
		const text = key.text ?? "";
		if (key.id === "+" || key.id === "=" || text === "+") {
			zoomBy(2);
			return true;
		}
		if (key.id === "-" || key.id === "_" || text === "-") {
			zoomBy(0.5);
			return true;
		}
		if (key.id === "0" || text === "0") {
			resetZoom();
			return true;
		}
		if (key.id === "[" || text === "[") {
			panBy(-0.1);
			return true;
		}
		if (key.id === "]" || text === "]") {
			panBy(0.1);
			return true;
		}
		switch (key.id) {
			case "left":
				scrubBy(-step);
				return true;
			case "shift+left":
				scrubBy(-step * 10);
				return true;
			case "right":
				scrubBy(step);
				return true;
			case "shift+right":
				scrubBy(step * 10);
				return true;
			case "l":
				toggleLive();
				return true;
			case "s":
				cycleSpeed();
				return true;
			case "r":
				restart();
				return true;
			case "home":
				goHome();
				return true;
			case "end":
				goEnd();
				return true;
		}
		// The overlay holds the keys: nothing under it should see them.
		return true;
	};

	return {
		graph,
		loading,
		error,
		live,
		playing,
		speed,
		cursor,
		window: viewport,
		...(props.sessionName === undefined ? {} : { sessionName: props.sessionName }),
		terminalRows: props.terminalRows,
		displayX,
		viewWindow,
		cursorState,
		toggleLive,
		togglePlay,
		cycleSpeed,
		restart,
		goHome,
		goEnd,
		scrubTo,
		scrubBy,
		zoomBy,
		resetZoom,
		panBy,
		action,
		onKey,
	};
}

interface Grid {
	put(row: number, col: number, ch: string): void;
	line(row: number): string;
}

function createGrid(width: number, height: number): Grid {
	const rows = Array.from({ length: height }, () => Array.from({ length: width }, () => " "));
	return {
		put(row, col, ch) {
			if (row < 0 || row >= rows.length || col < 0 || col >= width) return;
			rows[row]![col] = ch;
		},
		line(row) {
			return (rows[row] ?? []).join("");
		},
	};
}

/** Paint the node-link graph at cursor time into at most `maxRows` rows (terminal fallback). */
function renderGraph(graph: FamilyGraph, state: FamilyCursorState, width: number, maxRows: number): string[] {
	const theme = currentTheme();
	const layout = layoutRows(graph.nodes, state.nodes);
	if (layout.length === 0) return [theme.style("muted", "  No sessions yet at this time.")];
	const shown = layout.slice(0, maxRows);
	const rowOf = new Map<string, number>();
	for (let i = 0; i < layout.length; i++) rowOf.set(layout[i]!.node.id, i);
	const grid = createGrid(width, Math.max(1, shown.length));

	// Node labels first (their widths let message links route around them).
	const labels = new Map<number, string>();
	for (let i = 0; i < shown.length; i++) {
		const row = shown[i]!;
		const { glyph } = statusGlyph(row.node.status);
		const suffix = row.node.status === "ended" ? "" : ` · ${row.node.status}`;
		const available = Math.max(0, width - (row.depth * DEPTH_COLS + 2));
		labels.set(i, available > 0 ? truncate(`${glyph} ${row.node.label}${suffix}`, available) : "");
	}

	// Message links (dashed, arrowed) before tree connectors so spawn edges stay solid at crossings.
	const messagesByPair = new Map<string, { from: string; to: string; count: number }>();
	for (const edge of graph.edges) {
		if (edge.kind !== "message" || !state.edges.has(edge.id)) continue;
		const key = `${edge.from}\0${edge.to}`;
		const entry = messagesByPair.get(key);
		if (entry) entry.count++;
		else messagesByPair.set(key, { from: edge.from, to: edge.to, count: 1 });
	}
	for (const pair of messagesByPair.values()) {
		const fromIndex = rowOf.get(pair.from);
		const toIndex = rowOf.get(pair.to);
		if (fromIndex === undefined || toIndex === undefined) continue;
		if (fromIndex === toIndex || fromIndex >= shown.length || toIndex >= shown.length) continue;
		const fromRow = shown[fromIndex]!;
		const toRow = shown[toIndex]!;
		const fromCol = fromRow.depth * DEPTH_COLS;
		const toCol = toRow.depth * DEPTH_COLS;
		const countTag = pair.count > 1 ? String(pair.count) : "";
		const goingRight = toCol > fromCol;
		if (fromCol !== toCol) {
			const senderLabelEnd = fromCol + 2 + (labels.get(fromIndex)?.length ?? 0);
			const hStart = goingRight ? Math.max(fromCol + 1, senderLabelEnd + 1) : fromCol - 1;
			const lo = Math.min(hStart, toCol);
			const hi = Math.max(hStart, toCol);
			for (let c = lo; c <= hi; c++) {
				if (c === fromCol) continue;
				grid.put(fromIndex, c, "╌");
			}
		}
		const down = toIndex > fromIndex;
		const step = down ? 1 : -1;
		for (let r = fromIndex + step; r !== toIndex; r += step) grid.put(r, toCol, "╎");
		if (toIndex - step === fromIndex && fromCol !== toCol) {
			// Adjacent rows: the arrowhead sits on the sender row beside the receiver column.
			grid.put(fromIndex, toCol + (goingRight ? -1 : 1), goingRight ? "▸" : "◂");
		} else {
			grid.put(toIndex - step, toCol, down ? "▾" : "▴");
			if (countTag) grid.put(toIndex - step, toCol + 1, countTag);
		}
	}

	// Solid spawn connectors, rails and node markers, colored per row.
	const rowTones: string[] = [];
	for (let i = 0; i < shown.length; i++) {
		const row = shown[i]!;
		for (const ancestorIndex of row.ancestors) {
			const ancestor = shown[ancestorIndex]!;
			if (ancestor.lastDescendant > i) grid.put(i, ancestor.depth * DEPTH_COLS, "│");
		}
		if (row.parentIndex !== undefined) {
			const parent = shown[row.parentIndex]!;
			const connectorCol = parent.depth * DEPTH_COLS;
			grid.put(i, connectorCol, parent.lastDescendant === i ? "└" : "├");
			grid.put(i, connectorCol + 1, "─");
			grid.put(i, connectorCol + 2, "─");
			grid.put(i, connectorCol + 3, "─");
		}
		const markerCol = row.depth * DEPTH_COLS;
		const ended = state.ended.has(row.node.id);
		const { glyph, tone } = statusGlyph(row.node.status);
		grid.put(i, markerCol, glyph);
		const labelStart = markerCol + 2;
		const label = labels.get(i) ?? "";
		for (let c = 0; c < label.length; c++) grid.put(i, labelStart + c, label[c]!);
		rowTones.push(ended ? "dim" : tone);
	}

	const out = shown.map((_, i) => theme.style(rowTones[i], grid.line(i)));
	if (layout.length > maxRows) {
		const extra = layout.length - maxRows;
		out.push(theme.style("dim", `  … ${extra} more node${extra === 1 ? "" : "s"}`));
	}
	return out;
}

/** Paint the compressed-timeline strip: event ticks, gap markers, ruler with playhead, clock readout. */
function renderTimeline(
	graph: FamilyGraph,
	x: number,
	win: FamilyTimelineWindow,
	width: number,
	live: boolean,
	playing: boolean,
	speed: number,
): string[] {
	const theme = currentTheme();
	const timeline = graph.timeline;
	const inner = Math.max(10, width - 2);
	const span = Math.max(1, win.span);
	const colOf = (axisX: number): number => Math.round(((axisX - win.start) / span) * (inner - 1));
	// A stronger marker replaces a weaker one already drawn in the same cell.
	const RANK_BY_GLYPH: Record<string, number> = { " ": -1, "·": 0, "▲": 1, "◇": 2, "⇥": 3 };
	const GLYPH_BY_KIND: Record<string, string> = { spawn: "▲", message: "◇", end: "·" };
	const ticks = Array.from({ length: inner }, () => " ");
	for (const event of graph.events) {
		const axis = familyTimelineAtEpoch(timeline, event.time);
		if (axis < win.start || axis > win.end) continue;
		const col = clamp(colOf(axis), 0, inner - 1);
		const glyph = GLYPH_BY_KIND[event.kind] ?? "·";
		if ((RANK_BY_GLYPH[glyph] ?? 0) >= (RANK_BY_GLYPH[ticks[col]!] ?? -1)) ticks[col] = glyph;
	}
	for (const gap of timeline.gaps) {
		if (gap.at < win.start || gap.at > win.end) continue;
		ticks[clamp(colOf(gap.at), 0, inner - 1)] = "⇥";
	}
	const tickRow = theme.style("muted", ` ${ticks.join("")}`);
	const playCol = clamp(colOf(x), 0, inner - 1);
	const ruler = Array.from({ length: inner }, (_, i) => (i === playCol ? "●" : "─"));
	const rulerRow = ` ${theme.style(live ? "accent strong" : "accent", ruler.join(""))}`;
	const elapsed = formatFamilyClock(x);
	const total = formatFamilyClock(timeline.span);
	const zoom = win.span < timeline.span - 1e-9 ? ` · ${(timeline.span / win.span).toFixed(1)}x` : "";
	const mode = live
		? theme.style("accent strong", "● LIVE")
		: theme.style(playing ? "accent" : "muted", `${playing ? "▶" : "❚❚"} ${speed}x`);
	const readout = ` ${mode} ${theme.style("muted", `${elapsed} / ${total}${zoom}`)}`;
	return [tickRow, rulerRow, readout];
}

export function FamilyGraphOverlay(props: FamilyGraphOverlayProps): JSXNode {
	const state = createFamilyGraphState(props);
	let timelineWidth = 40;

	const headerRow = (width: number): string => {
		const theme = currentTheme();
		const g = state.graph();
		const name = props.sessionName?.trim();
		const title = name ? `Session family · ${name}` : "Session family";
		const facts = g
			? ` · ${g.nodes.length} node${g.nodes.length === 1 ? "" : "s"} · ${g.edges.filter(e => e.kind === "message").length} msg · ${g.timeline.gaps.length} gap${g.timeline.gaps.length === 1 ? "" : "s"}`
			: "";
		return truncate(theme.style("accent strong", title) + theme.style("muted", facts), width);
	};
	const footerRow = (width: number): string =>
		truncate(
			currentTheme().style(
				"dim",
				"space play · ←/→ scrub · +/- zoom · [/] pan · l live · s speed · r replay · esc close",
			),
			width,
		);

	const onTimelineMouse = (event: MouseEvent): boolean => {
		const g = state.graph();
		if (!g) return false;
		if (event.button !== "left" || (event.action !== "press" && event.action !== "drag")) return false;
		const win = state.viewWindow(g);
		const inner = Math.max(10, timelineWidth - 2);
		const ratio = clamp((event.col - 1) / (inner - 1), 0, 1);
		state.scrubTo(win.start + ratio * win.span);
		return true;
	};

	const canvasView = (): JSXNode[] => [
		<canvas key="head" paint={(width: number) => [headerRow(width)]} />,
		<canvas
			key="graph"
			paint={(width: number) => {
				const g = state.graph();
				if (state.loading() && !g) return [currentTheme().style("muted", "  Scanning session family…")];
				if (state.error() && !g) return [currentTheme().style("error", `  ${state.error()}`)];
				if (!g) return [];
				const cursor = state.cursorState(g);
				const maxRows = Math.max(3, state.terminalRows() - 7);
				const rows = renderGraph(g, cursor, width, maxRows);
				if (state.error()) rows.push(currentTheme().style("warning", `  refresh failed: ${state.error()}`));
				return rows;
			}}
		/>,
		<canvas
			key="timeline"
			paint={(width: number) => {
				timelineWidth = width;
				const g = state.graph();
				if (!g) return [];
				return renderTimeline(
					g,
					state.displayX(g),
					state.viewWindow(g),
					width,
					state.live(),
					state.playing(),
					state.speed(),
				);
			}}
			onMouse={onTimelineMouse}
		/>,
		<canvas key="footer" paint={(width: number) => [footerRow(width)]} />,
	];

	return (
		<col key="family-graph" onKey={state.onKey}>
			{() => (nativeSupports("el") && nativeFeature("styles") ? FamilyGraphNative({ state }) : canvasView())}
		</col>
	);
}
