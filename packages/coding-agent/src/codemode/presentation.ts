/**
 * Presentation of `tools.codemode: only`.
 *
 * In `only` mode the wire tool set collapses to `codemode` plus the tools the agent loop and the
 * user-interaction affordances need top-level (`ask`, `todo`, `task`, `yield`, `wait`, `goal`).
 * Every other enabled tool — built-ins, MCP tools, extension tools — stays in the registry and in
 * the eval bridge's enabled set, so scripts call it as `await tools.<name>(args)` through the same
 * validated, approval-gated path as a direct call; it is only hidden from the direct tool
 * declarations the model sees.
 */

/** Tools that stay top-level in `codemode: only` mode: the sandbox itself plus loop and user-affordance tools. */
export const CODEMODE_ONLY_TOP_LEVEL_TOOLS: Readonly<Record<string, true>> = {
	codemode: true,
	ask: true,
	todo: true,
	task: true,
	yield: true,
	wait: true,
	goal: true,
};

/**
 * Names of the selected tools `codemode: only` hides from the top-level declarations. Empty when
 * `only` is not active or `codemode` is not among the selected tools.
 */
export function codemodeOnlyHiddenNames(selected: readonly { readonly name: string }[], only: boolean): Set<string> {
	if (!only || !selected.some(({ name }) => name === "codemode")) return new Set();
	return new Set(selected.filter(({ name }) => !CODEMODE_ONLY_TOP_LEVEL_TOOLS[name]).map(({ name }) => name));
}
