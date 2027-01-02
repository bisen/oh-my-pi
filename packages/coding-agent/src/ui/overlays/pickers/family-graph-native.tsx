/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/graph` drawn natively in Tern: `el` rows styled by `family-graph.css`
 * (depth-indented spawn tree with connector rails and elbows, status glyphs,
 * message badges with hovercards), a `slider` timeline on the compressed
 * axis (event ticks, collapsed-gap markers, drag scrub) and a play bar of
 * native buttons. Shown only where the terminal draws `el` and takes program
 * stylesheets (`nativeSupports("el") && nativeFeature("styles")`); the canvas
 * renderer in `family-graph.tsx` covers the rest.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import type { TspPropNode } from "@oh-my-pi/pi-wire";
import {
	type FamilyCursorState,
	type FamilyGraph,
	type FamilyNode,
	familyTimelineTicks,
	type FamilyTimelineWindow,
	formatFamilyClock,
} from "../../../modes/view-model/overlays/session-family-graph";
import type { FamilyGraphState } from "./family-graph";
import { formatIdleGap, layoutRows, statusGlyph } from "./family-graph-layout";
import css from "./family-graph.css" with { type: "text" };

/** Deepest indent the stylesheet has rules for; deeper rows clamp to it. */
const MAX_DEPTH = 12;
/** Columns the adaptive ruler ticks are laid out for. */
const TICK_WIDTH_CHARS = 80;

/*
 * Position rules the stylesheet cannot enumerate itself: one indent and lane
 * column per depth, and one percent bucket per ruler/gap label. Classes stay
 * static so the `el` nodes carry no inline styles (Tern ignores `style`).
 */
const generated = [
	...Array.from({ length: MAX_DEPTH + 1 }, (_, d) => `.fg-row.d${d}{padding-left:${10 + d * 16}px}`),
	...Array.from({ length: MAX_DEPTH + 1 }, (_, d) => `.fg-lanes.w${d}{width:${d * 16}px}`),
	...Array.from({ length: MAX_DEPTH + 1 }, (_, d) => `.c${d}{left:${7 + d * 16}px}`),
	...Array.from({ length: 101 }, (_, p) => `.p${p}{left:${p}%}`),
].join("\n");
installNativeStylesheet("omp-family-graph", `${css}\n${generated}`);

function percentOf(x: number, win: FamilyTimelineWindow): number {
	if (win.span <= 0) return 0;
	return Math.max(0, Math.min(100, Math.round(((x - win.start) / win.span) * 100)));
}

function textNode(text: string, style?: string): TspPropNode {
	return style ? { k: "text", p: { spans: [{ t: text, s: style }] } } : { k: "text", p: { text } };
}

function nodeHovercard(node: FamilyNode, ended: boolean): TspPropNode {
	const lines: TspPropNode[] = [
		textNode(node.label, "strong"),
		textNode(`${node.kind} · ${node.status}${ended ? " · ended" : ""}`, "muted"),
	];
	if (node.summary) lines.push(textNode(node.summary, "muted"));
	lines.push(textNode(`active ${formatFamilyClock(Math.max(0, node.lastActivity - node.spawnTime))}`, "muted"));
	if (node.file) lines.push(textNode(node.file, "path"));
	return { k: "col", p: { gap: "xs", role: "omp.graph.nodecard" }, c: lines };
}

interface MessageSummary {
	from: FamilyNode;
	count: number;
	excerpt?: string;
}

/** Message edges visible at the cursor, grouped by recipient and sender. */
function messagesByRecipient(graph: FamilyGraph, cursor: FamilyCursorState): Map<string, MessageSummary[]> {
	const nodes = new Map(graph.nodes.map(node => [node.id, node]));
	const grouped = new Map<string, Map<string, MessageSummary>>();
	for (const edge of graph.edges) {
		if (edge.kind !== "message" || !cursor.edges.has(edge.id)) continue;
		const from = nodes.get(edge.from);
		const to = nodes.get(edge.to);
		if (!from || !to) continue;
		let bySender = grouped.get(to.id);
		if (!bySender) {
			bySender = new Map();
			grouped.set(to.id, bySender);
		}
		const existing = bySender.get(from.id);
		if (existing) {
			existing.count++;
			if (!existing.excerpt && edge.excerpt) existing.excerpt = edge.excerpt;
		} else {
			bySender.set(from.id, { from, count: 1, ...(edge.excerpt ? { excerpt: edge.excerpt } : {}) });
		}
	}
	const out = new Map<string, MessageSummary[]>();
	for (const [toId, bySender] of grouped) out.set(toId, [...bySender.values()]);
	return out;
}

function messageHovercard(summaries: readonly MessageSummary[]): TspPropNode {
	const children: TspPropNode[] = [];
	for (const summary of summaries) {
		children.push(
			textNode(`${summary.from.label} → ${summary.count} message${summary.count === 1 ? "" : "s"}`, "strong"),
		);
		if (summary.excerpt) children.push(textNode(summary.excerpt, "muted"));
	}
	return { k: "col", p: { gap: "xs", role: "omp.graph.msgcard" }, c: children };
}

function header(state: FamilyGraphState): JSXNode {
	const graph = state.graph();
	const name = state.sessionName?.trim();
	const title = name ? `Session family · ${name}` : "Session family";
	const facts = graph
		? ` · ${graph.nodes.length} node${graph.nodes.length === 1 ? "" : "s"} · ${graph.edges.filter(edge => edge.kind === "message").length} msg · ${graph.timeline.gaps.length} gap${graph.timeline.gaps.length === 1 ? "" : "s"}`
		: "";
	return (
		<el key="head" tag="header" class="fg-head">
			<el key="title" tag="span" class="fg-title" text={title} />
			<el key="facts" tag="span" class="fg-facts" text={facts} />
		</el>
	);
}

function graphBody(state: FamilyGraphState): JSXNode {
	const graph = state.graph();
	if (!graph) {
		if (state.loading()) return <el key="note" tag="div" class="fg-note" text="Scanning session family…" />;
		return <el key="note" tag="div" class="fg-note error" text={state.error() ?? "No session data."} />;
	}
	const cursor = state.cursorState(graph);
	const layout = layoutRows(graph.nodes, cursor.nodes);
	const messages = messagesByRecipient(graph, cursor);
	const rows: JSXNode[] = [];
	if (layout.length === 0) {
		rows.push(<el key="empty" tag="div" class="fg-note" text="No sessions yet at this time." />);
	}
	for (let i = 0; i < layout.length; i++) {
		const row = layout[i]!;
		const node = row.node;
		const depth = Math.min(row.depth, MAX_DEPTH);
		const ended = cursor.ended.has(node.id);
		const { glyph } = statusGlyph(node.status);
		const rails = row.ancestors.filter(ancestor => layout[ancestor]!.lastDescendant > i);
		const parent = row.parentIndex === undefined ? undefined : layout[row.parentIndex]!;
		const incoming = messages.get(node.id);
		const count = incoming?.reduce((sum, summary) => sum + summary.count, 0) ?? 0;
		rows.push(
			<el
				key={`row-${node.id}`}
				tag="div"
				class={`fg-row d${depth} kind-${node.kind}${ended ? " ended" : ""}${node.status === "running" ? " active" : ""}`}
				title={node.summary ? `${node.label} · ${node.summary}` : node.label}
				hovercard={nodeHovercard(node, ended)}
			>
				<el key="lanes" tag="div" class={`fg-lanes w${depth}`}>
					{rails.map(ancestor => (
						<el
							key={`rail-${ancestor}`}
							tag="div"
							class={`fg-rail c${Math.min(layout[ancestor]!.depth, MAX_DEPTH)} kind-${layout[ancestor]!.node.kind}`}
						/>
					))}
					{parent ? (
						<el
							key="elbow"
							tag="div"
							class={`fg-elbow c${Math.min(parent.depth, MAX_DEPTH)} kind-${parent.node.kind}${parent.lastDescendant === i ? " last" : ""}`}
						/>
					) : null}
				</el>
				<el key="glyph" tag="span" class={`fg-glyph st-${node.status} kind-${node.kind}`} text={glyph} />
				<el key="name" tag="span" class="fg-name" text={node.label} />
				{node.status !== "ended" ? <el key="state" tag="span" class="fg-state" text={node.status} /> : null}
				{incoming && count > 0 ? (
					<el
						key="msg"
						tag="span"
						class="fg-msg"
						text={`✉ ${count}`}
						title={`${count} message${count === 1 ? "" : "s"}`}
						hovercard={messageHovercard(incoming)}
					/>
				) : null}
			</el>,
		);
	}
	if (state.error()) {
		rows.push(<el key="refresh-error" tag="div" class="fg-note warning" text={`refresh failed: ${state.error()}`} />);
	}
	return (
		<el key="graph" tag="div" class="fg-graph" role="omp.graph.nodes">
			{rows}
		</el>
	);
}

function timeline(state: FamilyGraphState): JSXNode | null {
	const graph = state.graph();
	if (!graph) return null;
	const timeline = graph.timeline;
	if (timeline.span <= 0 || timeline.segments.length === 0) {
		return (
			<el key="timeline" tag="div" class="fg-timeline">
				<el key="empty" tag="div" class="fg-note" text="No events yet." />
			</el>
		);
	}
	const win = state.viewWindow(graph);
	const x = state.displayX(graph);
	const ticks = familyTimelineTicks(timeline, TICK_WIDTH_CHARS, win);
	const gaps = timeline.gaps.filter(gap => gap.at >= win.start && gap.at <= win.end);
	const live = state.live();
	const playing = state.playing();
	const zoomed = win.span < timeline.span - 1e-9;
	return (
		<el key="timeline" tag="div" class="fg-timeline" role="omp.graph.timeline">
			<el key="ruler" tag="div" class="fg-ruler">
				{ticks.map(tick => (
					<el key={`tick-${tick.x}`} tag="span" class={`fg-tick p${percentOf(tick.x, win)}`} text={tick.label} />
				))}
			</el>
			<slider
				key="scrub"
				role="omp.graph.scrub"
				variant="accent"
				min={win.start}
				max={win.end}
				value={x}
				ticks={ticks.length > 0 ? ticks.map(tick => tick.x) : false}
				format="duration"
				input
				aria="Timeline"
				title="Drag to scrub"
				onInput={value => state.scrubTo(value)}
				onChange={event => {
					if (typeof event.value === "number") state.scrubTo(event.value);
				}}
			/>
			{gaps.length > 0 ? (
				<el key="gaps" tag="div" class="fg-gaps">
					{gaps.map(gap => {
						const label = formatIdleGap(gap.to - gap.from);
						return (
							<el
								key={`gap-${gap.at}`}
								tag="span"
								class={`fg-gap p${percentOf(gap.at, win)}`}
								text={`+${label}`}
								title={`${label} idle, collapsed`}
							/>
						);
					})}
				</el>
			) : null}
			<el key="readout" tag="div" class="fg-readout">
				<el
					key="mode"
					tag="span"
					class={`fg-mode${live ? " live" : playing ? " playing" : ""}`}
					text={live ? "● LIVE" : playing ? "▶ PLAY" : "❚❚ PAUSED"}
				/>
				{live ? null : <el key="speed" tag="span" class="fg-speed" text={`${state.speed()}x`} />}
				<el
					key="clock"
					tag="span"
					class="fg-clock"
					text={`${formatFamilyClock(x)} / ${formatFamilyClock(timeline.span)}`}
				/>
				{zoomed ? (
					<el key="zoom" tag="span" class="fg-zoom" text={`${(timeline.span / win.span).toFixed(1)}x zoom`} />
				) : null}
			</el>
		</el>
	);
}

function playBar(state: FamilyGraphState): JSXNode {
	const live = state.live();
	const playing = state.playing();
	return (
		<buttons key="bar" variant="toolbar" size="sm" label="Playback" onAction={act => state.action(act)}>
			<button
				key="play"
				text={playing ? "Pause" : "Play"}
				icon={playing ? "pause" : "play"}
				keys={["space"]}
				actions={{ click: "play" }}
			/>
			<button key="live" text="Live" on={live} keys={["l"]} actions={{ click: "live" }} />
			<button key="speed" text={`Speed ${state.speed()}x`} keys={["s"]} actions={{ click: "speed" }} />
			<button key="replay" text="Replay" keys={["r"]} actions={{ click: "replay" }} />
			<button key="home" text="Start" keys={["home"]} actions={{ click: "home" }} />
			<button key="end" text="End" keys={["end"]} actions={{ click: "end" }} />
			<button key="zoom-out" text="Zoom −" keys={["-"]} actions={{ click: "zoom-out" }} />
			<button key="zoom-in" text="Zoom +" keys={["+"]} actions={{ click: "zoom-in" }} />
			<button key="zoom-fit" text="Fit" keys={["0"]} actions={{ click: "zoom-fit" }} />
		</buttons>
	);
}

/** The whole `/graph` body in Tern. */
export function FamilyGraphNative(props: { readonly state: FamilyGraphState }): JSXNode {
	const state = props.state;
	return (
		<el key="fg" tag="div" class="fg" role="omp.graph" onAction={act => state.action(act)}>
			{() => header(state)}
			{() => graphBody(state)}
			{() => timeline(state)}
			{() => playBar(state)}
			<el
				key="hints"
				tag="div"
				class="fg-hints"
				text="space play · ←/→ scrub · +/- zoom · [/] pan · l live · s speed · r replay · esc close"
			/>
		</el>
	);
}
