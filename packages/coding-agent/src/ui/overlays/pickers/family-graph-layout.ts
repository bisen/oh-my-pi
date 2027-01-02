/**
 * Row layout shared by `/graph`'s renderers: the DFS pre-order over the
 * visible spawn tree (parents before children, subtree ends for connectors)
 * and the per-status glyph. Pure, no I/O.
 */
import type { FamilyNode } from "../../../modes/view-model/overlays/session-family-graph";

/** One visible node in pre-order with what its row needs to draw connectors. */
export interface GraphRow {
	node: FamilyNode;
	depth: number;
	parentIndex?: number;
	/** Row indexes of the node's ancestors, root first; the last one is its parent. */
	ancestors: number[];
	/** Row index of the last row in this node's subtree (itself when it has no visible children). */
	lastDescendant: number;
}

/** DFS pre-order over the visible spawn tree: parent rows, depths and subtree ends. */
export function layoutRows(nodes: readonly FamilyNode[], visible: ReadonlySet<string>): GraphRow[] {
	const children = new Map<string, FamilyNode[]>();
	const roots: FamilyNode[] = [];
	for (const node of nodes) {
		if (!visible.has(node.id)) continue;
		if (node.parentId && visible.has(node.parentId)) {
			const list = children.get(node.parentId);
			if (list) list.push(node);
			else children.set(node.parentId, [node]);
		} else roots.push(node);
	}
	for (const list of children.values()) list.sort((a, b) => a.spawnTime - b.spawnTime || a.id.localeCompare(b.id));
	roots.sort((a, b) => (a.kind === "main" ? -1 : b.kind === "main" ? 1 : a.spawnTime - b.spawnTime));
	const rows: GraphRow[] = [];
	const visit = (node: FamilyNode, depth: number, parentIndex: number | undefined, ancestors: number[]): void => {
		const index = rows.length;
		rows.push({
			node,
			depth,
			...(parentIndex !== undefined ? { parentIndex } : {}),
			ancestors,
			lastDescendant: index,
		});
		const kids = children.get(node.id) ?? [];
		const childAncestors = [...ancestors, index];
		for (const kid of kids) visit(kid, depth + 1, index, childAncestors);
		rows[index]!.lastDescendant = rows.length - 1;
	};
	for (const root of roots) visit(root, 0, undefined, []);
	return rows;
}

/** The status glyph and its theme tone token. */
export function statusGlyph(status: FamilyNode["status"]): { glyph: string; tone: string } {
	switch (status) {
		case "running":
			return { glyph: "●", tone: "accent strong" };
		case "idle":
			return { glyph: "○", tone: "success" };
		case "parked":
			return { glyph: "◌", tone: "muted" };
		case "aborted":
			return { glyph: "✕", tone: "error" };
		case "pending":
			return { glyph: "◌", tone: "dim" };
		default:
			return { glyph: "◍", tone: "dim" };
	}
}

/** A compact duration for collapsed idle-gap labels (`45s`, `3m`, `2h 10m`, `1d 4h`). */
export function formatIdleGap(ms: number): string {
	const seconds = Math.round(ms / 1_000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const restMinutes = minutes % 60;
	if (hours < 24) return restMinutes > 0 ? `${hours}h ${restMinutes}m` : `${hours}h`;
	const days = Math.floor(hours / 24);
	const restHours = hours % 24;
	return restHours > 0 ? `${days}d ${restHours}h` : `${days}d`;
}
