/**
 * `slider`: the terminal fallback for Tern's slider — the label, a track filled
 * to the value, and the value as text. Dragging is Tern's; here it draws the
 * value the program gave it.
 */
import type { TspSliderProps } from "@oh-my-pi/pi-wire";
import { definePainter } from "../paint";
import { lineBlock } from "./badge";
import { styledText } from "./layout";
import { MAX_TRACK, track } from "./progress";

const ATTACHED_UNITS: Record<string, true> = {
	"%": true,
	"°": true,
	"×": true,
	x: true,
	"‰": true,
	"′": true,
	"″": true,
};

function formatSliderValue(props: TspSliderProps, value: number): string {
	if (props.format === "percent") return `${Math.round(value * 100)}%`;
	if (props.format === "duration") {
		const ms = Math.max(0, Math.round(value));
		if (ms < 1_000) return `${ms} ms`;
		if (ms < 60_000) return `${Number((ms / 1_000).toFixed(1))} s`;
		const minutes = Math.floor(ms / 60_000);
		const seconds = Math.round((ms % 60_000) / 1_000);
		return seconds > 0 ? `${minutes} min ${seconds} s` : `${minutes} min`;
	}
	const text = String(Math.round(value * 100) / 100);
	const unit = props.unit ?? "";
	if (!unit) return text;
	return ATTACHED_UNITS[unit] ? `${text}${unit}` : `${text} ${unit}`;
}

definePainter("slider", (node, cx) => {
	const props = node.props() as TspSliderProps;
	const min = props.min ?? 0;
	const max = props.max ?? 100;
	const value = Math.min(max, Math.max(min, props.value ?? min));
	const ratio = max > min ? (value - min) / (max - min) : 0;
	const label = props.label ? styledText(cx.theme, props.label) : "";
	const cells = Math.max(4, Math.min(MAX_TRACK, Math.floor(cx.width / 3)));
	const bar = track(cx, cells, ratio, "accent");
	const parts = [label, bar, cx.theme.style("muted", formatSliderValue(props, value))].filter(Boolean);
	return lineBlock(parts.join(" "), cx);
});
