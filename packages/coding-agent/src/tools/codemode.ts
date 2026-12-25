/**
 * `codemode`: one JavaScript script that calls other tools in a QuickJS/WASM sandbox.
 *
 * The model writes a short script (`await tools.read({...})`, `Promise.all(...)`, loops) and only
 * the script's `text()`/returned value reaches its context; nested results never enter the
 * transcript. Nested calls go through the eval bridge (`callSessionTool`), so validation,
 * approval tiers, extension hooks, and ACP permission apply exactly as for a direct call.
 * `eval` stays the full Bun/Python power tool; `codemode` is the confined orchestrator.
 */
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import {
	CODEMODE_TOOL_NAME,
	codemodeDescription,
	executeCodemode,
	type CodemodeToolDetails,
} from "../codemode/runtime";
import type { ToolSession } from ".";

const codemodeSchema = type({
	code: type("string").describe("Raw JavaScript body of an async function. No code fence."),
});

export type CodemodeParams = typeof codemodeSchema.infer;

/** `codemode` — run one JavaScript script that calls other tools in a QuickJS sandbox. */
export class CodemodeTool implements AgentTool<typeof codemodeSchema, CodemodeToolDetails> {
	readonly name = CODEMODE_TOOL_NAME;
	readonly approval = "exec" as const;
	readonly loadMode = "essential" as const;
	readonly label = "Codemode";
	readonly strict = true;
	readonly parameters = codemodeSchema;

	readonly formatApprovalDetails = (args: unknown): string[] => {
		const code =
			args !== null && typeof args === "object" && typeof (args as CodemodeParams).code === "string"
				? (args as CodemodeParams).code
				: "";
		return [`Code:\n${code.length > 2000 ? `${code.slice(0, 2000)}…` : code}`];
	};

	readonly intent = (): string => "running a codemode script";

	get summary(): string {
		return "Run JavaScript in a sandbox that calls other tools; only the script's output reaches the context";
	}

	/** The script environment plus the live `codemode` tool section for this session. */
	get description(): string {
		return this.session ? codemodeDescription(this.session) : codemodeDescription(undefined);
	}

	constructor(private readonly session?: ToolSession) {}

	static createIf(session: ToolSession): CodemodeTool {
		return new CodemodeTool(session);
	}

	async execute(
		toolCallId: string,
		params: CodemodeParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<CodemodeToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<CodemodeToolDetails>> {
		if (!this.session) {
			throw new Error("codemode requires a session");
		}
		return await executeCodemode({ toolCallId, code: params.code, session: this.session, signal, onUpdate });
	}
}
