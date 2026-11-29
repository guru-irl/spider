# Async decisions and status report

Date: 2026-11-29. Status: design approved in chat, section by section. This document awaits the maintainer's review before the implementation plan is written.

## Goal

Agents in long sessions need decisions from the user. Today they ask in chat, and the user has to scroll back through hours of transcript to find the question and its context. Asking tools such as rpiv-ask-user-question block the agent and take over the chat bar until the user answers.

Spider adds two things:

- **Decisions.** The session's main agent posts a decision with its full context and keeps working. The user answers whenever they like, in a fullscreen screen, and the answer reaches the agent as a message.
- **Status.** The agent keeps a high-level status report current. The user can open it fullscreen at any time to see what is done, what is in progress and what waits on them.

The question format and option widgets are ported from [rpiv-ask-user-question](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-ask-user-question) (MIT). The flow is new: nothing blocks.

## Decisions made with the maintainer

| Topic | Decision |
| --- | --- |
| Approach | Spider-native: new `spider ask` and `spider status` verbs, spider storage and spider UI, porting rpiv's question format and widgets. rpiv is neither installed nor vendored. |
| Who can ask | Only the session's main agent. Subagents keep reporting problems to their parent, as today. |
| Blocking | Never. Posting returns at once. The agent keeps working, or ends its turn and waits if it has nothing else to do. |
| Entry point | A small link on the right, under the docked subagent rows. A click opens a fullscreen screen. |
| Context | Required. Every decision says why it is needed, and every option says what it does and costs. |
| Answer in the transcript | Looks like a sent message, with its own caret. |
| Answered decisions | Disappear from the screen. There is no "change your answer": the user tells the agent in chat. Withdrawn decisions disappear too. |
| Layout | A: a list on the left, the selected decision on the right. The right pane scrolls like spider's other panes. |
| Icon | A balance scale, not a question mark, on the link and as the answer caret: Font Awesome `scale-balanced` (U+F24E) from the Nerd Font. It renders at the size of the subagent robot icon. The Material Design scale (U+F05D1) rendered smaller in the design preview. |
| Link text | "2 open decisions", or "1 open decision". |
| Waiting text | None in the link or list. |
| Status | Kept current by the agent, with a nudge when stale, written in ketchup's voice, and shown fullscreen. |

## What the user sees

Below the docked subagent rows, right-aligned, up to two links appear. Each appears only once it has content:

- ` 2 open decisions` (or `1 open decision`), in the session accent. It appears while at least one decision is open. Like spider's other Nerd icons, the glyph gets a pad cell so it can draw at full size.
- ` status · 12m ago`, gray: the route icon (Font Awesome `route`, U+EDA6, with a pad cell) and the word in the muted colour, the age dim. It appears after the first report.

Where the links sit:

- With one or two subagents, the links take their own row under the subagent rows.
- With three or more, the dock shows two subagent rows and the `+N more` row, and the links sit on the right of that row, so they never add a line.
- With no subagents, the links get a row of their own.
- While the user picks a subagent (Alt+Shift+Up), that row keeps its picker text and the links are hidden until the picker closes.
- If both links don't fit beside `+N more`, the status link drops first. If the decisions link still doesn't fit, it moves to its own row.

A click on a link, a key (Alt+Shift+D for decisions, Alt+Shift+S for status, both configurable), or `/decisions` and `/status` opens that screen fullscreen. Plain Alt+D stays pi's delete-word-forward. Esc returns to the chat. Opening a screen never touches the chat bar's text or cursor.

When the user answers, the answer appears in the transcript as a sent-message band, with the balance-scale caret in place of `❯`. The decision title follows, dimmed, then the chosen option or the user's own words, and the note on the next line if there is one.

## Agent interface

### `spider ask`

`op` selects the operation.

**post** creates a decision and returns its id (`D1`, `D2`, ..., numbered per session) at once.

| Field | Required | Rule |
| --- | --- | --- |
| `title` | yes | Short label for the list. At most 60 characters. |
| `why` | yes | What is blocked, what depends on the answer and what the agent found. It must stand alone, without the chat. At least 40 characters. |
| `question` | yes | The question itself. |
| `options` | yes | 2 to 4. Each has `label` (at most 60 characters, unique in the decision) and `effect` (required: what happens and what it costs, at least 20 characters). An optional `preview` holds Markdown: code, a mock or a config snippet. |
| `recommended` | no | `{ label, reason }`. `label` must name an option. |
| `multiSelect` | no | Default false. |
| `waiting` | no | Default false. True when the agent has stopped for this decision. |

The user can always type an answer of their own and add a note. The labels `Other`, `Type something.` and `Next` are reserved, as in rpiv. At most 8 decisions can be open per session.

**update** changes an open decision's fields when the agent learns something new. The screen marks it as updated until the user views it.

**withdraw** takes `id` and a `reason`, and closes a decision that no longer matters. It leaves the screen. If the user is on it, the screen says why first.

**list** returns open decisions in full and answered or withdrawn ones in brief. The agent uses it after a compaction, for example. Answered entries include the answer and note.

Each refusal states the field and the fix, worded for the model.

### `spider status`

**set** replaces the report:

| Field | Required | Rule |
| --- | --- | --- |
| `headline` | yes | One line. |
| `done` | yes | Short bullets, possibly empty. |
| `now` | yes | Short bullets. |
| `next` | yes | Short bullets. |
| `risks` | no | Short bullets. |

"Waiting on you" is not a field. The screen builds it from the open decisions, so it can never be stale or forgotten. The last 5 reports are kept.

**view** returns the current report.

### Agent guidance

The tool description and spider's managed `AGENTS.md` block say:

- Post a decision instead of asking in chat. Never ask the same thing in both.
- After posting, keep working if there is other work. If not, end the turn with one line saying what you are waiting on, and set `waiting` on that decision.
- Write `why` and each `effect` so the user can decide without scrolling.
- Update the status report when a long task starts, after each milestone and when the user asks for progress. Answer progress questions from the report.

## Delivery

When the user submits an answer:

1. Spider saves it. The decision leaves the screen.
2. Spider sends a `spider.decision` message into the session through pi's message API:
   - when the agent is working, it is delivered as a steer, so the agent sees it after its current step;
   - when the agent is idle, it starts a new turn. If manual compaction is running, the answer waits until compaction ends;
   - several answers produce one message each, in answer order.
3. The model reads the decision's id, title and question, the choice or the user's own words, and the note. The message is marked as the user's decision, not chat.
4. Pi's send call returns no receipt, so spider marks the answer delivered once the message appears in the session's saved entries. On the next session start, it compares saved answers with those entries and sends only the ones that never arrived. A reload or resume never duplicates an answer. If Escape interrupts delivery before Pi saves the message, the next prompt carries the answer without restarting the stopped turn. If Pi exits first, the answer is sent on the next session start.

When the agent ends a turn with a `waiting` decision open, spider sets pi's program status to blocked (kind `question`, label "Waiting for your decision") and emits `herdr:blocked`, so Herdr flags the session the way it flags other sessions that need the user. An answer or a withdrawal clears the status. An open decision without `waiting` never sets it.

## Status upkeep

- After about 20 minutes of active agent time since the last `status set`, spider adds a one-line reminder to the agent's context at its next step. The setting is `decisions.statusNudgeMinutes`.
- The reminder never interrupts a step, repeats at most once per interval, and never fires while the agent is idle. It is for the agent and does not appear in the transcript.
- `/skill:ketchup` reads the current report and the open decisions before anything else, so a catch-up and the screen agree.
- Reports use ketchup's voice: plain words about what changed for the user, short bullets, no hashes or jargon.

## Screens

Both screens are fullscreen overlays drawn with spider's UI kit, in the style of `/agents` and `/todos`. Mocks: `decisions-a.png`, `status.png`, `links.png` and `answer-band.png`, from the design review, updated for the decisions above. The icon test sheet compares the candidate glyphs on the same cell grid.

### Decisions

- Header: `Decisions · N open`, then the project path and session name.
- Left column: open decisions, oldest first, by title only, with a small "new" or "updated" mark. Tab and Shift+Tab move between decisions; a click selects one.
- Right pane, scrollable with the mouse wheel and PgUp/PgDn, using spider's reader component:
  - title;
  - **Why**;
  - the question;
  - the options, numbered, each with its effect, and the recommended mark with its reason;
  - a preview beside the options at 110 columns or more, below them when narrower;
  - the "Type something." row;
  - the note.
- Keys:
  - ↑ and ↓ move between the options and the "Type something." row, and 1 to 4 pick an option directly; a click on an option picks it;
  - Space toggles an option in a multi-select decision;
  - Enter submits;
  - `n` opens the note;
  - Esc closes and keeps the draft until the next reload.
- After a submit, the next open decision is selected. When none are left, the screen closes.
- A decision posted while the screen is open appears in the list, marked new. An update marks it updated. A withdrawal of the decision on screen shows the reason, then removes it.

### Status

- Header: `Status · updated 12m ago`, then the project path and session name.
- Sections: the headline, Done, Now, Next, Waiting on you and Risks. Items added since the user last opened the screen are marked.
- A "Waiting on you" entry opens that decision.
- The pane scrolls like the decisions pane.

## Storage

The per-project database gets two tables, through db-core's migrations:

- `decisions`: session id; per-session number; title; why; question; options as JSON; recommended; multi-select; waiting; state (open, answered or withdrawn); answer as JSON; note; withdraw reason; and created, updated, answered and delivered times.
- `status_reports`: session id, version, report as JSON and created time. Older versions beyond the last 5 are pruned on write.

A resumed session sees its own rows. A new or forked session starts empty. Both tables are plain local tables at schema version 14: no triggers and no roam capture, so roaming's layout check and wire format are unaffected.

## Failure modes

| Case | Behavior |
| --- | --- |
| No interactive UI (print mode, or a host without custom UI) | `ask post` refuses: nobody can answer here, so ask in the final reply. `status set` still saves. |
| Called from a subagent | Refuses: put the question or status in your report to the parent. |
| Invalid input | Refuses with the field and the fix. Nothing is saved. |
| Database unavailable | Refuses and points to `/doctor`. |
| Posting with 8 already open | Refuses with field `decisions`. Withdraw one or wait for an answer before posting. |
| pi reloads between save and delivery | The answer is sent on the next start, unless the session's entries already have it. |
| The screen is open during a reload | It closes. Drafts are not kept across a reload. |

## Testing

Tests observe behavior: what the model receives, what the screen renders, and what is stored.

- The verbs: every validation rule and limit; update, withdraw and list; refusals for subagents and for no UI.
- Storage: survives `/reload` and resume; new and forked sessions start empty; status pruning.
- Delivery: a busy agent gets a steer; an idle agent starts a turn; several answers arrive in order; exactly once after a reload; blocked status set and cleared.
- Screens: rendered output at 80 and 120 columns; scrolling; preview placement; link states; clicking each link; the keys; live new, update and withdraw.
- The nudge, under a fake clock: fires after the interval of active time, never while idle, at most once per interval.
- The answer band renders with the balance-scale caret, the title and the note.

## Credits

`NOTICE.md` and the README credits list name rpiv-ask-user-question by juicesharp (MIT) for the question format, validation rules and option widgets.

## Delivery plan

Three pull requests, in order. The implementation plan settles the exact split:

1. The verbs, storage, delivery and the answer band.
2. The links and the decisions screen.
3. Status: the verb's screen, the nudge, blocked status and the ketchup changes. This PR also adds a README section on decisions and status, with a screenshot made from staged demo data like the other README images.

## Out of scope

- Questions from subagents or other sessions, and a shared list across sessions.
- Showing open decisions in Herdr's Spider panel. The blocked flag is in scope; a list is a later step.
- Changing an answer after submitting it.
- Carrying decisions and status to another machine when a session moves. They stay on the original host. A later step: if a session with an open decision moves, the decisions screen says the session moved instead of queueing an answer it will never see.
- Localization.
