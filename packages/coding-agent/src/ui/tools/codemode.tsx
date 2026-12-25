/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `codemode`: one QuickJS script run that calls other tools. Each call is one run box: the
 * script source, a compact row per nested tool call (`id`, `name`, `status`, `durationMs`,
 * `error`), and the script's output or error as the run result, under a foot with the state and
 * wall time.
 *
 * Terminal look: `codemode` (styled by the shared run-box styles).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { CodemodeNestedCall, CodemodeToolDetails } from "../../codemode/runtime";
import { type OutputMeta, stripOutputNotice } from "../../tools/output-meta-format";
import type { ToolHead, ToolPresenter, ToolResult, ToolView, ToolViewState } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";
import { RunBox, RunFoot, type RunFootProps, RunInput, RunOutput, type RunState } from "./run";

interface CodemodeArgs {
	readonly code?: string;
}

const DEFAULT_PREVIEW_LINES = 8;

/** One nested call as a single status row. */
function callRow(call: CodemodeNestedCall): JSXNode {
	const spans: TspSpan[] = [
		{ t: call.id, s: "muted" },
		{ t: ` ${call.name}`, s: "toolTitle" },
		{ t: ` ${call.status}`, s: call.status === "ok" ? "success" : call.status === "error" ? "error" : "muted" },
	];
	if (call.durationMs !== undefined) spans.push({ t: ` ${Math.max(0, Math.round(call.durationMs))}ms`, s: "muted" });
	if (call.error) spans.push({ t: ` ${call.error}`, s: "error" });
	return <text key={`call-${call.id}`} role="omp.tool.codemode.call" spans={spans} wrap="word" />;
}

/** The script's text output without its outer truncation notice (the foot names the spill). */
function scriptOutput(result: ToolResult<CodemodeToolDetails>, meta: OutputMeta | undefined): string {
	const raw = resultText(result);
	// The header the tool prepends is a fixed three lines: state, wall time, `Output:`.
	const body = raw.replace(/^Script (?:completed|failed)\nWall time [^\n]*\nOutput:\n/u, "");
	return stripOutputNotice(body, meta).trimEnd();
}

function runState(result: ToolResult<CodemodeToolDetails>, state: ToolViewState): RunState {
	if (state.cancelled === true) return "cancelled";
	if (state.isPartial) return "running";
	if (result.isError) {
		// A timed-out script fails with its timeout error in the body; the details do not carry
		// a `timedOut` flag, so the message is the signal.
		return resultText(result).includes("Script timed out") ? "timed-out" : "failed";
	}
	return "done";
}

function codemodeHead(details: CodemodeToolDetails | undefined): ToolHead {
	const calls = details?.calls ?? [];
	const failed = calls.filter(call => call.status === "error" || call.status === "cancelled").length;
	return {
		title: "Codemode",
		...(calls.length > 0
			? { meta: [`${calls.length} call${calls.length === 1 ? "" : "s"}${failed > 0 ? ` · ${failed} failed` : ""}`] }
			: {}),
	};
}

function callView(args: CodemodeArgs, state: ToolViewState): ToolView {
	const code = typeof args.code === "string" ? args.code : "";
	const foot: RunFootProps | undefined = state.executionStarted
		? { state: state.cancelled ? "cancelled" : "running", elapsedMs: state.elapsedMs }
		: undefined;
	return {
		head: codemodeHead(undefined),
		body: (
			<RunBox nodeKey="codemode">
				{code.trim().length > 0 && <RunInput source={code} role="omp.tool.codemode.input" lang="js" wrap={false} />}
				{foot && <RunFoot {...foot} />}
			</RunBox>
		),
		preview: "children",
	};
}

function resultView(result: ToolResult<CodemodeToolDetails>, state: ToolViewState, args?: CodemodeArgs): ToolView {
	const details = result.details;
	const context = state.renderContext as { readonly previewLines?: number; readonly frozen?: boolean } | undefined;
	const previewLines = context?.previewLines ?? DEFAULT_PREVIEW_LINES;
	const stateWord = runState(result, state);
	const meta = details?.meta;
	const output = scriptOutput(result, meta);
	const facts: string[] = [];
	if (details?.notice) facts.push(details.notice);
	if (details?.outputTruncated) facts.push(`output budget ${details.outputTruncated.maxOutputTokens} tokens`);
	if (details?.maxToolCalls) facts.push(`call budget ${details.maxToolCalls}`);
	const code = typeof args?.code === "string" ? args.code : "";
	const calls = details?.calls ?? [];
	return {
		head: codemodeHead(details),
		body: (
			<RunBox nodeKey="codemode" tone={stateWord === "failed" ? "error" : stateWord === "timed-out" ? "warning" : undefined}>
				{code.trim().length > 0 && <RunInput source={code} role="omp.tool.codemode.input" lang="js" wrap={false} />}
				{calls.length > 0 && (
					<col key="calls" role="omp.tool.codemode.calls" gap="none">
						{calls.map(callRow)}
					</col>
				)}
				{output.length > 0 && (
					<RunOutput output={output} role="omp.tool.codemode.output" previewLines={previewLines} />
				)}
				<RunFoot state={stateWord} elapsedMs={state.elapsedMs} facts={facts} meta={meta} />
			</RunBox>
		),
		preview: "children",
	};
}

export const codemodePresenter: ToolPresenter<CodemodeArgs, CodemodeToolDetails> = {
	merge: true,
	call: callView,
	result: resultView,
};

registerToolPresenter("codemode", codemodePresenter);
