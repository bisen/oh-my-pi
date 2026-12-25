import { describe, expect, it } from "bun:test";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const text = (value: string): AgentToolResult<unknown> => ({ content: [{ type: "text", text: value }] });

function tool(name: string, result: AgentToolResult): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		async execute() {
			return result;
		},
	} as unknown as AgentTool;
}

/** A minimal ToolSession recording `recordBridgedToolResult` calls; no sqlite auth store. */
function sessionWith(tool: AgentTool): {
	session: ToolSession;
	recorded: Array<{ name: string; isError: boolean | undefined }>;
} {
	const recorded: Array<{ name: string; isError: boolean | undefined }> = [];
	const session = {
		cwd: "/tmp/test",
		hasUI: false,
		settings: undefined,
		getToolForEvalBridge: (name: string) => (name === tool.name ? tool : undefined),
		getToolByName: (name: string) => (name === tool.name ? tool : undefined),
		recordBridgedToolResult: (name: string, result: AgentToolResult) => {
			recorded.push({ name, isError: result.isError });
		},
	} as unknown as ToolSession;
	return { session, recorded };
}

describe("eval tool-bridge prewalk record", () => {
	it("records a successful bridged write so prewalk can arm on it", async () => {
		const write = tool("write", { ...text("wrote"), details: {} });
		const { session, recorded } = sessionWith(write);
		await callSessionTool("write", { path: "a.txt", content: "hi" }, { session });
		expect(recorded).toEqual([{ name: "write", isError: undefined }]);
	});

	it("records a failed bridged call too; the coordinator drops errors", async () => {
		const write = tool("write", { ...text("no"), isError: true });
		const { session, recorded } = sessionWith(write);
		await callSessionTool("write", { path: "a.txt", content: "hi" }, { session });
		expect(recorded).toEqual([{ name: "write", isError: true }]);
	});

	it("does not record tools the bridge refuses (checkpoint)", async () => {
		const checkpoint = tool("checkpoint", text("saved"));
		const { session, recorded } = sessionWith(checkpoint);
		await expect(callSessionTool("checkpoint", {}, { session })).rejects.toThrow(
			"cannot run through the eval bridge",
		);
		expect(recorded).toEqual([]);
	});
});
