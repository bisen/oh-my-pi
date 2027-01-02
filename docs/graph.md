# Session Family Graph

`/graph` opens a full-screen overlay that renders the current session family as a node-link graph: the main session plus every subagent, vibe worker, and advisor transcript beside it, with the spawn edges that link them and the messages that flowed between them. A timeline strip and a play bar replay how the family evolved; the overlay updates live while it is open.

In Tern (a terminal that draws `el` nodes and takes program stylesheets) the overlay renders natively: HTML-element rows styled by a stylesheet, native hover cards, a native slider timeline and native play-bar buttons. Other terminals get the character-canvas fallback with the same state, keys and timeline.

## What it shows

- **Nodes** are sessions and subagents. Each node shows a status glyph (`●` running, `○` idle, `◌` parked/pending, `✕` killed, `◍` finished), the agent id or display name, and — unless the node is finished — its registry status.
- **Spawn edges** are solid tree connectors (`├──`, `└──`): parent → child, drawn from the persisted lineage (`parentSession` headers, `task` tool calls and results, Vibe lifecycle entries). In Tern the same tree is drawn with depth indentation and connector rails.
- **Message edges** are dashed, arrowed links (`╌ ▸`, `╎ ▾`) in the canvas fallback; in Tern each recipient row carries a message-count pill whose hover card lists the senders and excerpts. Both read from `irc:incoming` custom messages and parent-steer (`parentIrc`) prompts in each recipient's transcript; a digit counts multiple messages.
- Nodes spawned after the cursor are hidden; nodes whose activity ended before it are dimmed.

## Timeline and play bar

The timeline is **compressed**: wall-clock idle stretches between events (longer than two minutes) collapse off the axis to a narrow sliver, so the axis spans active work rather than the days a family can sit idle. Each collapsed gap is marked with its duration (`+3m`, `+2h 10m`, `+1d 4h`); the playhead and elapsed/total readout are in active axis time. The axis ends at the last real event, so an idle live family holds still until a new event extends it.

The ruler ticks adapt to the visible span (50 ms to 24 h steps) and stay anchored while panning. Event ticks mark spawns (`▲`), messages (`◇`) and end-of-activity (`·`); in Tern the slider's own ticks mark them, and dragging the slider scrubs continuously.

| Key or input   | Action                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `l`            | Toggle **live** mode (the default when opened): hold the cursor at the last real event and follow registry changes.                      |
| `space`        | Play/pause the replay; entering play pauses live mode.                                                                                   |
| `←` / `→`      | Step the cursor (about 1% of the visible window); `Shift+←` / `Shift+→` step 10×.                                                        |
| `+` / `=`      | Zoom in around the cursor (×2).                                                                                                          |
| `-`            | Zoom out (÷2).                                                                                                                           |
| `0`            | Reset zoom to the whole timeline.                                                                                                        |
| `[` / `]`      | Pan the window left/right by 10% of its span.                                                                                            |
| Click / drag   | Scrub on the timeline: dragging the native slider in Tern, or clicking/dragging the canvas strip where the terminal reports the pointer. |
| `s`            | Cycle playback speed: 1x → 10x → 60x.                                                                                                    |
| `r`            | Restart the replay from the beginning.                                                                                                   |
| `Home` / `End` | Jump to the first or last event.                                                                                                         |
| `Esc` / `q`    | Close the overlay.                                                                                                                       |

In Tern the play bar also exposes Play/Pause, Live, Speed, Replay, Start/End and zoom buttons. In live mode the graph is the family as it is now; any play, scrub, pan or zoom-away action pauses live mode, and `l` returns to it. Playback advances along the compressed axis (active time), so idle gaps do not stall a replay.

## Data sources

The model reads the persisted lineage and the live registry, and never needs more than a line-filtered pass over each transcript (headers, `task` calls and results, `irc:incoming`/`parentIrc` messages, `vibe-session-lifecycle` entries); end-of-activity times come from file mtimes.

- **Lineage**: sub-session transcripts live beside the parent (`<parent-stem>/<AgentId>.jsonl`, nested for grandchildren; `__advisor*.jsonl` for advisors). Each child header names its `parentSession` and `forkTrigger`.
- **Spawns**: `task` tool calls and results in parent transcripts (`results[].id/agent`), and `vibe-session-lifecycle` custom entries for vibe workers. A spawn whose transcript never appeared still shows as a pending node.
- **Messages**: `custom_message` entries with `customType: "irc:incoming"` in the recipient transcript, and user steers carrying `parentIrc` in a subagent's transcript. Senders outside the family resolve to no edge.
- **Live state**: the agent registry (`running` / `idle` / `parked` / `aborted`), scoped to this session's tree, refreshed on registry and progress changes with a debounce — the same pattern the Agent Hub uses.

Advisor transcripts appear as read-only advisor nodes; they are observability records, like in the [Agent Hub](./agent-hub.md).

## Related surfaces

- [`/hub`](./agent-hub.md) is the live roster with steer/revive/kill controls and per-agent transcripts; `/graph` is the read-only map and timeline of the same family.
- [`/tree`](./tree.md) navigates the conversation's _branches within_ one session; `/graph` shows the _family of sessions_ around it.
- `agent://<id>` and `history://<id>` resolve a subagent's output and transcript.
