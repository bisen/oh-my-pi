import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const temporaryDirectories: string[] = [];
afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(directory => removeWithRetries(directory)));
});

async function tempDirectory(): Promise<string> {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "read-next-offset-")));
	temporaryDirectories.push(directory);
	return directory;
}

function createSession(directory: string): ToolSession {
	return {
		cwd: directory,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "read.defaultLimit": 10 }),
		getClientBridge: () => undefined,
		getArtifactsDir: () => path.join(directory, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(directory, "artifacts", "test.log") }),
	} as unknown as ToolSession;
}

const rows = (count: number) => `${Array.from({ length: count }, (_, i) => `row-${i + 1}.`).join("\n")}\n`;

describe("read structured nextOffset", () => {
	it("reports the next page offset on a limited read instead of hiding it in the notice", async () => {
		const directory = await tempDirectory();
		await fs.writeFile(path.join(directory, "data.txt"), rows(25));
		const tool = new ReadTool(createSession(directory));
		// Each page is bounded by read.defaultLimit; following nextOffset reaches EOF and clears it.
		let path_ = "data.txt";
		let nextOffset: number | undefined;
		const seen: number[] = [];
		for (let page = 0; page < 5; page++) {
			const result = await tool.execute(`r${page}`, { path: path_ });
			nextOffset = (result.details as ReadToolDetails | undefined)?.nextOffset;
			if (nextOffset === undefined) break;
			seen.push(nextOffset);
			path_ = `data.txt:${nextOffset}-`;
		}
		expect(seen).toEqual([11, 21]);
		expect(nextOffset).toBeUndefined();
		const finalRead = await tool.execute("rf", { path: "data.txt:21-" });
		expect((finalRead.details as ReadToolDetails | undefined)?.totalLines).toBe(25);
	}, 30_000);

	it("reports the continuation line on a byte-capped truncation", async () => {
		const directory = await tempDirectory();
		// Long lines force the byte budget to stop before the requested window ends (200 x 400 B > 50 KiB page).
		await fs.writeFile(
			path.join(directory, "long.txt"),
			`${Array.from({ length: 200 }, () => "x".repeat(400)).join("\n")}\n`,
		);
		const tool = new ReadTool(createSession(directory));
		const result = await tool.execute("r4", { path: "long.txt:raw:1-200" });
		const details = result.details as ReadToolDetails | undefined;
		expect(details?.truncation?.truncated).toBe(true);
		expect(details?.nextOffset).toBe((details?.truncation?.outputLines ?? 0) + 1);
	}, 30_000);
});
