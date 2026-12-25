import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildCodemodeCatalog,
	collectCodemodePendingNamespaces,
	executeCodemode,
	readCodemodeStore,
	resolveCodemodeDeadline,
	resolveCodemodeMaxToolCalls,
	resolveCodemodeNamespaceThreshold,
} from "@oh-my-pi/pi-coding-agent/codemode/runtime";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { CodemodeTool } from "@oh-my-pi/pi-coding-agent/tools/codemode";
import { codemodeOnlyHiddenNames } from "@oh-my-pi/pi-coding-agent/codemode/presentation";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const text = (value: string): AgentToolResult<unknown> => ({ content: [{ type: "text", text: value }] });

function tool(
	name: string,
	execute: (args: unknown) => Promise<AgentToolResult<unknown>> | AgentToolResult<unknown>,
	description = `${name} tool`,
): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: type({}),
		execute: async (_id: string, args: unknown) => execute(args),
	} as unknown as AgentTool;
}

/** An extension runner whose only job is to let `ExtensionToolWrapper` resolve approval from context. */
function approvalRunner(settings: Settings): ExtensionRunner {
	return {
		sessionSettings: settings,
		hasHandlers: () => false,
		consumeToolCallEmitted: () => false,
		hasUI: () => false,
		hasSessionApproval: () => false,
		sessionId: "codemode-test",
		cwd: "/tmp/test",
		runScoped<T>(fn: () => T): T {
			return fn();
		},
	} as unknown as ExtensionRunner;
}

function sessionWith(
	tools: AgentTool[],
	options: {
		approvalMode?: string;
		customEntries?: Array<{ customType: string; data: unknown }>;
		settings?: Record<string, unknown>;
		/** Names the eval description advertises; defaults to every registry tool. */
		advertisedEvalToolNames?: string[];
	} = {},
): { session: ToolSession; appended: Array<{ customType: string; data: unknown }> } {
	const settings = Settings.isolated({ "tools.approvalMode": options.approvalMode ?? "yolo", ...options.settings });
	const runner = approvalRunner(settings);
	// Every registry tool is approval-wrapped in a real session; mirror that so nested calls hit the gate.
	const registry = new Map(tools.map(entry => [entry.name, new ExtensionToolWrapper(entry, runner) as AgentTool]));
	const appended: Array<{ customType: string; data: unknown }> = [];
	const customEntries = (options.customEntries ?? []).map(entry => ({ type: "custom", ...entry }));
	const session: ToolSession = {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
		getToolByName: name => registry.get(name),
		getToolForEvalBridge: name => registry.get(name),
		getAdvertisedEvalToolNames: () => options.advertisedEvalToolNames ?? [...registry.keys()],
		getEvalBridgeToolNames: () => [...registry.keys()],
		getToolContext: () =>
			({
				settings,
				hasUI: false,
			}) as never,
		sessionManager: {
			getBranch: () => customEntries as never,
			appendCustomEntry: (customType: string, data?: unknown) => {
				appended.push({ customType, data });
				return "entry-id";
			},
		} as never,
	};
	return { session, appended };
}

describe("codemode", () => {
	it("runs a script in the sandbox and returns only text() output", async () => {
		const calls: unknown[] = [];
		const { session } = sessionWith([
			tool("echo", args => {
				calls.push(args);
				return text(JSON.stringify(args));
			}),
			tool("add", args => {
				const { a, b } = args as { a: number; b: number };
				return text(String(a + b));
			}),
		]);
		const result = await executeCodemode({
			toolCallId: "cm-1",
			code: `const [a, b] = await Promise.all([tools.echo({ v: 1 }), tools.echo({ v: 2 })]); text(a); return b;`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain('{"v":1}');
		expect(output).toContain('{"v":2}');
		expect(output).not.toContain("echo tool");
		expect(calls).toEqual([{ v: 1 }, { v: 2 }]);
		expect(result.details?.calls.map(call => [call.name, call.status])).toEqual([
			["echo", "ok"],
			["echo", "ok"],
		]);
	}, 30_000);

	it("has no host capabilities inside the sandbox", async () => {
		const { session } = sessionWith([]);
		const result = await executeCodemode({
			toolCallId: "cm-2",
			code: `return { bun: typeof Bun, process: typeof process, fetch: typeof fetch, require: typeof require, ws: typeof WebAssembly };`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(JSON.parse(output.slice(output.indexOf("{")))).toEqual({
			bun: "undefined",
			process: "undefined",
			fetch: "undefined",
			require: "undefined",
			ws: "undefined",
		});
	}, 30_000);

	it("rejects a nested call the approval gate denies and keeps running", async () => {
		const denied = tool("denied", () => text("should not run"));
		(denied as unknown as { approval: string }).approval = "exec";
		const { session } = sessionWith([denied], { approvalMode: "always-ask" });
		const result = await executeCodemode({
			toolCallId: "cm-3",
			code: `try { await tools.denied({}); text("ran"); } catch (error) { text("denied: " + error.message); } return "after";`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("denied:");
		expect(output).toContain("after");
		expect(output).not.toContain("should not run");
	}, 30_000);

	it("persists store() writes on the branch and loads them on the next call", async () => {
		const { session, appended } = sessionWith([], {
			customEntries: [{ customType: "codemode-store", data: { set: { prior: 7 }, delete: [] } }],
		});
		const result = await executeCodemode({
			toolCallId: "cm-4",
			code: `const seen = load("prior"); store("next", seen + 1); return seen;`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("7");
		expect(appended).toEqual([{ customType: "codemode-store", data: { set: { next: 8 }, delete: [] } }]);
		expect(
			readCodemodeStore([{ type: "custom", customType: "codemode-store", data: { set: { next: 8 }, delete: [] } }]),
		).toEqual({
			next: 8,
		});
	}, 30_000);

	it("ends a runaway script at its deadline", async () => {
		const { session } = sessionWith([]);
		const result = await executeCodemode({
			toolCallId: "cm-5",
			code: `// @options: {"timeout_ms": 300}\nwhile (true) {}`,
			session,
		});
		expect(result.isError).toBe(true);
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("Script timed out");
		// 300 ms clamps up to the tool's 1 s minimum and reports the clamp like eval and bash.
		expect(result.details?.notice).toBe("[timeout clamped: 0.3s → 1s]");
	}, 30_000);

	it("defaults to the declared 30 s deadline and caps it with tools.maxTimeout", async () => {
		const { session } = sessionWith([]);
		expect(resolveCodemodeDeadline(session).deadlineMs).toBe(30_000);
		expect(resolveCodemodeDeadline(session, 10_000)).toEqual({ deadlineMs: 10_000 });

		const capped = sessionWith([], { settings: { "tools.maxTimeout": 5 } });
		expect(resolveCodemodeDeadline(capped.session).deadlineMs).toBe(5_000);
		expect(resolveCodemodeDeadline(capped.session, 60_000)).toEqual({
			deadlineMs: 5_000,
			notice: "[timeout clamped: 60s → 5s]",
		});
		// A script with no options line stops at the configured ceiling, not a hardcoded 300 s.
		const result = await executeCodemode({
			toolCallId: "cm-7",
			code: `while (true) {}`,
			session: capped.session,
		});
		expect(result.isError).toBe(true);
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("Script timed out");
	}, 30_000);

	it("stops nested calls at the configured call budget", async () => {
		let ran = 0;
		const echo = tool("echo", () => {
			ran++;
			return text(`ok-${ran}`);
		});
		const { session } = sessionWith([echo], { settings: { "tools.codemodeMaxToolCalls": 3 } });
		expect(resolveCodemodeMaxToolCalls(session)).toBe(3);
		const result = await executeCodemode({
			toolCallId: "cm-8",
			code: `const out = [];
for (let i = 0; i < 5; i++) {
	try { out.push(await tools.echo({ i })); } catch (error) { out.push("err: " + error.message); }
}
return out.join(" | ");`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("ok-1 | ok-2 | ok-3 | err: Tool call budget exceeded");
		expect(ran).toBe(3);
		expect(result.details?.maxToolCalls).toBe(3);
		expect(result.details?.calls.map(call => call.status)).toEqual(["ok", "ok", "ok", "error", "error"]);
	}, 30_000);

	it("leaves the call budget unlimited when set to 0", async () => {
		const { session } = sessionWith([tool("echo", () => text("ok"))], {
			settings: { "tools.codemodeMaxToolCalls": 0 },
		});
		expect(resolveCodemodeMaxToolCalls(session)).toBe(0);
		const result = await executeCodemode({
			toolCallId: "cm-9",
			code: `for (let i = 0; i < 150; i++) await tools.echo({ i }); return "done";`,
			session,
		});
		expect(result.isError).toBeUndefined();
		expect(result.details?.calls).toHaveLength(150);
		expect(result.details?.maxToolCalls).toBe(0);
	}, 30_000);

	it("surfaces a structured value for the tools scripts read", async () => {
		const glob = tool("glob", () => ({
			content: [{ type: "text", text: "a.ts\nb.ts" }],
			details: { files: ["a.ts", "b.ts"], fileCount: 2, truncated: false },
		}));
		const { session } = sessionWith([glob]);
		const result = await executeCodemode({
			toolCallId: "cm-6",
			code: `const value = await tools.glob({ pattern: "*.ts" }); return value.count + ":" + value.files.join(",");`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("2:a.ts,b.ts");
	}, 30_000);

	it("surfaces a structured value for bash even when the command exits 0", async () => {
		// BashTool records `details.exitCode` only on a non-zero exit, so a successful run's details
		// carry the other bash fields but no exitCode. The script still gets the full shape.
		const bash = tool("bash", () => ({
			content: [{ type: "text", text: "hi\n" }],
			details: { wallTimeNoticeEmitted: false, timeoutSeconds: 300, wallTimeMs: 12.5 },
		}));
		const { session } = sessionWith([bash]);
		const result = await executeCodemode({
			toolCallId: "cm-bash-ok",
			code: `const v = await tools.bash({ command: "echo hi" }); return JSON.stringify({ exit_code: v.exit_code, timed_out: v.timed_out, out: v.output });`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain('{"exit_code":0,"timed_out":false,"out":"hi\\n"}');
	}, 30_000);

	it("groups MCP servers into namespaces only above mcp.namespaceThreshold", () => {
		const mcp = (server: string, toolName: string): AgentTool => {
			const entry = tool(`mcp__${server}_${toolName}`, () => text("ok"), `${toolName} on ${server}`);
			Object.assign(entry, { mcpServerName: server, mcpToolName: toolName });
			return entry;
		};
		const callables = (entries: AgentTool[]) => entries.map(tool => ({ tool, description: tool.description }));
		// Small server (2 tools) stays flat; large server (4 tools) becomes a namespace.
		const entries = [
			mcp("small", "a"),
			mcp("small", "b"),
			mcp("big", "one"),
			mcp("big", "two"),
			mcp("big", "three"),
			mcp("big", "four"),
		];
		const flat = buildCodemodeCatalog(callables(entries), 0);
		expect(flat.catalog.namespaces).toEqual([]);
		expect(flat.catalog.tools.every(tool => tool.namespace === undefined)).toBe(true);

		const grouped = buildCodemodeCatalog(callables(entries), 2);
		expect(grouped.catalog.namespaces.map(namespace => namespace.name)).toEqual(["big"]);
		expect(grouped.catalog.tools.filter(tool => tool.namespace === "big").map(tool => tool.name)).toEqual([
			"mcp__big_one",
			"mcp__big_two",
			"mcp__big_three",
			"mcp__big_four",
		]);
		expect(grouped.catalog.tools.filter(tool => tool.namespace === undefined).map(tool => tool.name)).toEqual([
			"mcp__small_a",
			"mcp__small_b",
		]);
		// The session's setting is what the catalog reads.
		const { session } = sessionWith(entries, { settings: { "mcp.namespaceThreshold": 2 } });
		expect(resolveCodemodeNamespaceThreshold(session)).toBe(2);
		const { session: defaultSession } = sessionWith(entries);
		expect(resolveCodemodeNamespaceThreshold(defaultSession)).toBe(12);
	});

	it("waits for a connecting MCP server and then calls its tool through the bridge", async () => {
		const mcpTool = (server: string, toolName: string): AgentTool => {
			const entry = tool(`mcp__${server}_${toolName}`, () => text(`${toolName} ran`), `${toolName} on ${server}`);
			Object.assign(entry, { mcpServerName: server, mcpToolName: toolName });
			return entry;
		};
		const { session } = sessionWith([]);
		const registry = new Map<string, AgentTool>();
		const connecting = Promise.withResolvers<void>();
		const manager = {
			listServers: () => [{ name: "github", origin: "config", transport: "stdio", status: "connecting", tools: [] }],
			waitForPendingConnections: () => connecting.promise,
		};
		const pending = collectCodemodePendingNamespaces(
			{ ...session, mcpManager: manager } as never,
			buildCodemodeCatalog([]).catalog,
		);
		expect(pending).toEqual([{ namespace: "github", server: "github" }]);
		// A tool arrives while the script waits on the connecting server: resolve the connect when the
		// script's pending call is observed waiting, not on a wall-clock guess.
		let sawPendingCall = false;
		const waiting = Promise.withResolvers<void>();
		const live = {
			...session,
			mcpManager: {
				...manager,
				waitForPendingConnections: () => {
					sawPendingCall = true;
					waiting.resolve();
					return connecting.promise;
				},
			},
			getToolForEvalBridge: (name: string) => registry.get(name),
			getAdvertisedEvalToolNames: () => [...registry.keys()],
			getEvalBridgeToolNames: () => [...registry.keys()],
		} as never;
		const resultPromise = executeCodemode({
			toolCallId: "cm-10",
			code: `const out = await tools.github__list_pulls({ owner: "x" }); return out;`,
			session: live,
		});
		await waiting.promise;
		expect(sawPendingCall).toBe(true);
		const arrived = mcpTool("github", "list_pulls");
		registry.set(arrived.name, arrived);
		connecting.resolve();
		const result = await resultPromise;
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("list_pulls ran");
		expect(result.details?.calls).toHaveLength(1);
		expect(result.details?.calls[0]?.status).toBe("ok");
	}, 30_000);

	it("reaches MCP tools the eval description omits because eval namespaces advertise them", async () => {
		const mcp = tool("mcp__fixture_tool_aa", () => text("mcp ok"), "tool_aa on fixture");
		Object.assign(mcp, { mcpServerName: "fixture", mcpToolName: "tool_aa" });
		// `eval` selected: the eval description drops MCP tools above `mcp.namespaceThreshold` (their
		// namespaces advertise them), but the bridge still accepts them and codemode must see them.
		const { session } = sessionWith([mcp], {
			advertisedEvalToolNames: [],
			settings: { "mcp.namespaceThreshold": 0 },
		});
		const result = await executeCodemode({
			toolCallId: "cm-mcp-1",
			code: `return await tools.mcp__fixture_tool_aa({});`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("mcp ok");
	}, 30_000);

	it("middle-elides output past max_output_tokens and spills the full text", async () => {
		const { session } = sessionWith([]);
		const spillPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "codemode-out-")), "spill.log");
		(session as { allocateOutputArtifact?: unknown }).allocateOutputArtifact = async () => ({
			id: "7",
			path: spillPath,
		});
		// 400 KB of text() output; a 1 000-token budget (~4 000 bytes) must middle-elide it.
		const chunk = "x".repeat(400);
		const result = await executeCodemode({
			toolCallId: "cm-out-1",
			code: `// @options: {"max_output_tokens": 1000}\nfor (let i = 0; i < 1000; i++) text(${JSON.stringify(chunk)});`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("output truncated to ~1000 tokens");
		expect(output).toContain("local://7.log");
		const saved = await Bun.file(spillPath).text();
		expect(saved).toContain(chunk);
		expect(saved.length).toBeGreaterThanOrEqual(1000 * 400);
		expect(result.details?.outputTruncated).toEqual({ maxOutputTokens: 1000 });
		// Head and tail both survive a middle elision: the truncated block keeps a head window, the
		// elision marker, and the tail window (not a tail-only cut).
		const body = result.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map(block => block.text)
			.find(text => text.includes("output truncated"));
		expect(body?.startsWith("==> text 1/1000")).toBe(true);
		expect(body).toContain("elided from the middle");
		// The tail window survives right before the notice line.
		expect(body?.split("\n[output truncated")[0]?.endsWith(chunk)).toBe(true);
		await fs.rm(path.dirname(spillPath), { recursive: true, force: true });
	}, 30_000);

	it("marks a column-capped read as truncated in the script value", async () => {
		const read = tool("read", () => ({
			content: [{ type: "text", text: "long line…" }],
			details: { meta: { limits: { columnTruncated: { maxColumn: 768 } } } },
		}));
		const { session } = sessionWith([read]);
		const result = await executeCodemode({
			toolCallId: "cm-col",
			code: `const v = await tools.read({ path: "long.txt" }); return JSON.stringify({ truncated: v.truncated, next: v.nextOffset ?? null });`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain('{"truncated":true,"next":null}');
	}, 30_000);

	it("keeps a failed nested task's salvaged usage", async () => {
		const task = tool("task", () => ({
			content: [{ type: "text", text: "subagent failed" }],
			details: { usage: { input: 40, output: 10, totalTokens: 50, cost: { total: 0.25 } } },
			isError: true,
		}));
		const { session } = sessionWith([task]);
		const result = await executeCodemode({
			toolCallId: "cm-task-fail",
			code: `try { await tools.task({ prompt: "x" }); } catch {} return "done";`,
			session,
		});
		expect(result.details?.calls[0]?.usage).toEqual({
			input: 40,
			output: 10,
			totalTokens: 50,
			cost: { total: 0.25 },
		});
	}, 30_000);

	it("renders real parameter types in declarations via the wire schema", () => {
		const read = {
			name: "read",
			description: "read",
			parameters: type({ path: "string" }),
			execute: async () => text("ok"),
		} as unknown as AgentTool;
		const { declarations } = buildCodemodeCatalog([{ tool: read, description: "read" }]);
		expect(declarations.get("read")).toContain("path: string");
	});

	it("namespaces reserved MCP server names and aliases tools.<namespace>.<method>", () => {
		const mcp = (server: string, toolName: string): AgentTool => {
			const entry = tool(`mcp__${server}_${toolName}`, () => text("ok"), `${toolName} on ${server}`);
			Object.assign(entry, { mcpServerName: server, mcpToolName: toolName });
			return entry;
		};
		const entries = [mcp("fetch", "a"), mcp("fetch", "b"), mcp("fetch", "c")];
		const grouped = buildCodemodeCatalog(
			entries.map(entry => ({ tool: entry, description: entry.description })),
			2,
		);
		expect(grouped.catalog.namespaces.map(namespace => namespace.name)).toEqual(["fetch_mcp"]);
		expect(grouped.catalog.tools.every(entry => entry.namespace === "fetch_mcp")).toBe(true);
		expect(grouped.aliases.get("fetch_mcp__a")).toBe("mcp__fetch_a");
	});

	it("lists connecting MCP servers as pending namespaces in the discovery catalog", () => {
		const { session } = sessionWith([]);
		const manager = {
			listServers: () => [{ name: "github", origin: "config", transport: "stdio", status: "connecting", tools: [] }],
			waitForPendingConnections: () => Promise.resolve(),
		};
		const pending = collectCodemodePendingNamespaces(
			{ ...session, mcpManager: manager } as never,
			buildCodemodeCatalog([]).catalog,
		);
		const { catalog } = buildCodemodeCatalog([], 0, pending);
		expect(catalog.namespaces).toEqual([
			{
				name: "github",
				description: "MCP server github (connecting)",
				aliases: ["github"],
				pending: true,
			},
		]);
	});

	it("hides direct declarations except codemode and loop essentials in only mode", () => {
		const selected = ["codemode", "read", "glob", "mcp__github_list", "task", "ask", "todo", "yield", "wait", "goal"];
		// off/on: nothing hidden.
		expect(
			codemodeOnlyHiddenNames(
				selected.map(name => ({ name })),
				false,
			).size,
		).toBe(0);
		// only without codemode selected: nothing hidden (the setting only applies while codemode is on).
		expect(
			codemodeOnlyHiddenNames(
				selected.filter(name => name !== "codemode").map(name => ({ name })),
				true,
			).size,
		).toBe(0);
		const hidden = codemodeOnlyHiddenNames(
			selected.map(name => ({ name })),
			true,
		);
		expect([...hidden].sort()).toEqual(["glob", "mcp__github_list", "read"]);
	});

	it("exposes the codemode tool class with its session catalog description", () => {
		const { session } = sessionWith([tool("read", () => text(""))]);
		const codemode = new CodemodeTool(session);
		expect(codemode.name).toBe("codemode");
		expect(codemode.loadMode).toBe("essential");
		expect(codemode.description).toContain("tools.<name>");
		expect(codemode.description).toContain("read");
	});
});
