# Spider terminal UI guidelines

## Input, transcript, and replies

Draw the editor and sent messages on the theme's `userMessageBg`. In `dracula-plus-glass` it is `#101012`, darker than the surrounding Herdr glass. Use `▄` and `▀` for the half-row edges, with no background behind the unfilled half. Draw the bar in the left half of column zero for the full band height: `▖` on the top edge, `▌` on text rows, and `▘` on the bottom edge. The rest of column zero uses the default background, leaving a half-cell gap before the strip starts in column one. The editor bar uses the current `accent` or `bashMode`, regardless of thinking level. Spider blue (`#82aaff`) is the default accent in `dracula-plus-glass`. The remaining edge cells use the strip color. Scrolled edges show a dim hidden-line count beside the half-cell bar. Keep Pi's cursor and completion keys. Show the completion menu above the band so the band stays in place when the dock fits. If the dock does not fit in the terminal, Pi clips around the cursor and can move the input row or hide the band's bottom edge.

Sent messages and decision answers use the same left-half bar in the session accent. Put the `❯` caret or decision scale icon in column two, and align wrapped text under the first row's text. A one-line message takes one text row with a half-row edge above and below, at rest and on hover. Keep Pi's Markdown and OSC 133 markers. `ui.inputBand: false` restores Pi's editor and message styling.

The queue sits below the active status card or working line and above the agent dock and editor. Queued steering and follow-up messages use the same strip and half-cell bar as input, with a dim bar and hourglass in place of the sent-message caret. Each queued message has one content row with its own top and bottom half-edges. The last queued message and the editor keep separate half-edges. Keep Pi's queue ordering and truncation. Keep one blank row between the active status and the first queued band. Hide the edit hint for the recognized queue display, and preserve Pi's spacer and hint in the fallback. In fullscreen, a click on any queued band runs Pi's dequeue action, restoring all queued messages to the editor. The keyboard dequeue shortcut remains available. Do not add a transcript status line when a message is queued during compaction.

When copy buttons are enabled in fullscreen, replies use a hover frame with
rounded lines in `borderMuted`, without fill. Keep the local timestamp at the
left of the bottom edge, visible only on hover. Reserve the frame space at rest
so hover does not move the reply. Omit the timestamp if it does not fit. Replies
keep their copy actions at the right of the bottom edge. Keep the copy label's
one-space pad and let Pi handle clicks outside the actions.

An aborted assistant reply shows a red failure cross followed by Pi's abort message in red. Failed and truncated replies show a red or yellow labelled pill followed by the detail. Text mode omits the icons in those pills.

Manual compaction cancellation uses the red failure cross and `Compaction cancelled`, while manual and automatic failures use the red `error` pill followed by Pi's full detail in normal text. Text mode omits the icons, and automatic cancellation keeps Pi's dim status line.

In fullscreen, mouse selection uses a blue background (`#264f78`) while keeping
text foregrounds. Hide selected block and bar glyphs so the highlight stays
rectangular. Keep the original characters for Pi's clipboard copy. If the
host selection method is not recognized, leave Pi's selection unchanged.

Cache warms between user prompts share one dim notice. Move it below intervening transcript content and show the count, available AIC estimate, and any Pi notes.

Cache misses show a warning icon and `Cache miss` label. Dim details show Pi's reason, if any, the re-billed token count, and the estimated extra cost. Show AIC for Copilot models when rates are available. For other models, keep Pi's dollar estimate when available.

## Card layout

1. Pi owns the transcript spacer and the default tool box. Notification renderers return their box without another spacer. Keep both half-edges between adjacent cards, including across empty assistant turns. Remove the full spacer there so the two unpainted halves form one row of terminal background. Next to assistant text, thinking, or other plain content, keep Pi's spacer. Use Pi's `outputPad` when supplied and one column otherwise. Draw the status bar with `▖`, `▌`, and `▘` in the left half of column zero, matching the editor and queue. Keep column one as the gutter. A title pill may paint that cell without moving the bar. Use `dim` for ordinary cards and running compaction, `accent` for a compaction receipt, `warning` for warning and question escalations, and `error` for blocked escalations. Exec and subagent run cards use `dim` while running, `success` on success, and `error` on failure. Cancelled or killed runs stay `dim`. Keep one cell of fill on the right by default, with no outline.
2. Put the icon and title in the same square pill. At the default Pi padding, the pill starts at cell 1, the icon at cell 2, and the label at cell 5. Keep one cell of padding after the label and one space before the title details. A pill without an icon keeps its one-cell left padding and aligns its label at cell 5. The solid pill uses bold `#101012` text on the bar color. Pi and third-party tools keep their own titles. Use italics for agent roles and intercom name pills.
3. Put status markers, run arrows, and the `$` command prompt at cell 2. Start body text and wrapped lines at cell 5. The glyph and text columns stay the same in both icon styles.
4. Leave one blank row after a Spider or intercom title if there is a body. Do not add a row to a title-only card. Keep one blank row between call details and their result, and between items such as parallel runs.
5. Show run and session names where available. Intercom send and ask, and Spider message receipts, fall back to the typed target if the recipient has no known name. Keep the original target in model-facing results.
6. Use a status icon and a color. Use the plain status icons for success, failure, and warning markers.
7. Use `toolErrorBg` for failures and blocked escalations. Use `toolPendingBg`
   for warnings, questions, and running work. Use `toolSuccessBg` for success.
   Pi chooses the background for default tool shells. These tokens and
   `customMessageBg` share the strip color in `dracula-plus-glass`. Status and
   error text still carry their colors. Title details use `toolTitle`, not `accent`.
8. Use `sectionRule` only when the body has more than one group.

Use `renderOpaquePill` for small terminal highlights. Reverse video keeps their colors opaque in Herdr when it blends cell backgrounds. Keep normal backgrounds for card bodies, editor bands, panels, and selections.

Fit every line to the available display width. A collapsed run shows up to two
wrapped instruction lines, with an ellipsis when text remains. Expanded runs
show all instructions. Do not add Ctrl+O hints to run or search cards; retain
counts for hidden output lines. Respect Ctrl+O expansion without
repeating call details in the result. In fullscreen, click an incoming intercom,
run completion, or slash command card to toggle that card. Ctrl+O resets the
card to Pi's global expansion state. Escalations always show the full summary
and do not claim clicks. Pi owns clicks on tool results. Spider mouse handlers
claim only their own targets and return `{ handled: true }` only there.

### Exec example

The following example uses text icons. The command is bold in the UI.

```text
▌ ◆  exec
▌
▌ $  npm run check
▌
▌ ✓  exit 0 · 1 line
▌    Manifest matches generated files.
```

### Escalation example

The command is bold and `worker` is italic in the UI.

```text
▌ ◆  escalation  tia-3 · worker
▌
▌ ▲  warning · The rebuild found two missing manifest entries. I will check
▌    the packaging logs before trying another build.
```

### Intercom names and received messages

Use a square pill with italic text and one space on each side for call targets, incoming senders, receipt headings, and session lists. Cap the name at 32 terminal cells, including the ellipsis. Use the session accent when known or pick a Dracula accent from the name, using the same hash as Herdr. Mix 22% accent into the row background. Use the theme's text color when the accent falls below 4.5:1 contrast against the tint. Do not style names inside a reply body or change the model-facing text.

For a `machine/name` address, keep `machine/` in the surrounding text color and put only the decoded name in the pill, so an agent has the same color in every card. When a receipt wraps a name in quotes, the pill replaces the quotes on screen.

A received message has a title with the sender name and machine. A local
sender uses the short hostname, retaining its case. A remote sender uses the
configured machine alias. A collapsed message shows a one-line preview aligned
with the title text. An expanded message wraps the body at the same indent and
adds dim details. Reply details do not show message IDs.

### Decision and status receipts

Align receipt bodies with the card's title text. A decision receipt shows its ID, action, and title, with `waiting` when set. Expanded receipts list the options and mark the recommendation. Decision lists show one row per decision.

A status refresh receipt says whether an update was requested. It does not claim publication. Status shows the latest report's age and warns when there are newer facts. Earlier reports show a local date and keep their published evidence. In the live parent session, press `r` on the latest report to request a refresh. The header shows whether the report was requested or is being written, and the key does nothing while the report is in progress. The latest report updates in place; earlier reports and other views stay open. Current pull requests are separate and open from Status when available.

When the session requests a table, show the published workstream, state, and next action in `/status` and the expanded `status view` card. For a pause, show the resume condition instead of suggesting work has restarted. Keep full details and evidence available. Use labeled rows when the three columns cannot fit. Keep notifications and history headlines short.

### Organism card

Put the status and the memory and skill counts on one summary row. Put the review instruction below the summary when there is staged work.

### Compaction cards

Put the moon inside the title pill. Show the context before compaction
and Pi's estimate for the summary alone as two bars on the same scale. Round to
an eighth of a cell so a small summary does not fill a whole cell. The summary
estimate does not include the retained conversation. Show billing in a dim row
when Pi has a bill to show.

Click `open ↗` in fullscreen mode to read that compaction in tabs. Run
`/compaction` to open the latest compaction on the current branch. The reader
shows an overview, one tab per summary section, and the full summary. When the
summary has no section headings, the reader uses a single Summary tab beside
the overview. Use Tab to switch sections and Esc to close. When content
scrolls, the reader shows Pi's auto-hiding track and draggable thumb. Pi still
owns Ctrl+O and clicks elsewhere on the card.

### Memory cards

Pills are square highlights with one space on each side and no Powerline caps. The tint variant uses bold colored text on a background mixed 22% toward that color from the card background. The solid variant uses the color as its background with bold `#101012` text; muted and gray use a 35% gray background with the theme's foreground text. Both icon styles use the same highlight; without theme colors, the padded label remains plain.

Recall and pending entries use tint pills for categories. Preference uses `#c792ea`, convention uses `#8be9fd`, and tool-quirk uses `#ffb86c`. Failure, correction, and insight use the theme's error, warning, and success colors. Unknown categories use muted.

Align recall and pending content after the widest category. Wrap continuations at cell 5, the card text column. Recall links and the match count are dim. Remember receipts show the status icon, category, scope, and outcome on the first row.

Search uses the memory category pill for memory results and neutral muted pills for other kinds. The first sentence or line of a memory is its title. Any remaining text is the snippet. Start each snippet on the card text column. Highlight whole query words in the title and snippet with bold accent color. Show source paths and the result count in dim text.

### Startup update notices

Put pi version and package updates directly below the loaded resources band, with one row per kind. Put the update icon inside a square `warning` pill, and use `accent` for the update command and changelog link. When package names do not fit, omit whole names and show `+N more`.

### Exit card

On normal quit, the card shows the final spin web, the session name or
`Session ended`, and the visit duration. Changes are always shown. Token rows
appear when the visit has assistant usage. The credit row is omitted when no
calls were priced. Otherwise it shows the plain compact amount the footer
shows, such as `33k AIC`, with no `~` or `≥` prefix.
Compactions appear only when the visit has any. Usage and compaction counts
include work on branches visited before tree navigation.

### Intercom route results

A relayed ask, send, or reply shows its route and any skipped relays in dim rows
below the result when its route footer can be removed. Failed operations show
`tried via <relay>`. An ask's route describes the question, not the reply.
Direct and local routes have no route row.

## Icon sets

All UI icons come from `packages/ui/src/icons.ts`. The `text` set is the
monochrome default. Its glyphs are present in Menlo, DejaVu Sans Mono, and
Cascadia Code. The `nerd` set uses Nerd Font glyphs where listed below. Exec uses the Spider web in the title and `$` on the command row. Intercom and `contact_supervisor` use the walkie-talkie (`U+EFC0`). Organism uses the chip (`U+F061A`).

Nerd Font private-use icons include one pad cell. A following separator adds a
second space. Shared Unicode glyphs and the footer moon do not add a pad cell.
Copy buttons use the Nerd pad as the separator, so their clickable columns
stay the same.

| Role | Text | Nerd |
| --- | --- | --- |
| agent | ◇ U+25C7 | 󱙺 U+F167A |
| spider | ◆ U+25C6 | 󰯊 U+F0BCA |
| warning | ▲ U+25B2 | 󰀪 U+F002A |
| failure | × U+00D7 | 󰅖 U+F0156 |
| cacheMiss | ! U+0021 | 󱙀 U+F1640 |
| success | ✓ U+2713 | 󰄬 U+F012C |
| question | ? U+003F | 󰋖 U+F02D6 |
| running | ● U+25CF | ● U+25CF |
| open | ○ U+25CB | ○ U+25CB |
| paused | ■ U+25A0 | ■ U+25A0 |
| queued | ○ U+25CB | ○ U+25CB |
| active | ◆ U+25C6 | ◆ U+25C6 |
| prompt | ❯ U+276F | ❯ U+276F |
| execPrompt | $ U+0024 | $ U+0024 |
| pending | >< | 󰔟 U+F051F |
| task | → U+2192 | 󰘍 U+F060D |
| runTask | ↳ U+21B3 | ↳ U+21B3 |
| result | ↑ U+2191 | 󰁜 U+F005C |
| update | ↑ U+2191 |  U+F0AA |
| message | → U+2192 | 󰇰 U+F01F0 |
| reply | ← U+2190 | 󰼠 U+F0F20 |
| broadcast | » U+00BB | 󰬣 U+F0B23 |
| handoff | → U+2192 | 󱦰 U+F19B0 |
| pin | † U+2020 | 󰤱 U+F0931 |
| modelDefault | ← U+2190 | 󰁍 U+F004D |
| copy | □ U+25A1 | 󰆏 U+F018F |
| copied | ✓ U+2713 | 󰄬 U+F012C |
| content | □ U+25A1 | □ U+25A1 |
| bullet | • U+2022 | • U+2022 |
| select | ▸ U+25B8 | ▸ U+25B8 |
| arrowLeft | ← U+2190 | ← U+2190 |
| arrowRight | → U+2192 | → U+2192 |
| arrowUp | ↑ U+2191 | ↑ U+2191 |
| arrowDown | ↓ U+2193 | ↓ U+2193 |

## Activity marks

The usage footer orders its statistics as context, session credits (`AIC`),
the billing period's UTC start month and percentage, cache-hit rate (`CH`),
input and output tokens, and cache read and write tokens. If space is tight,
drop cache read and write tokens, input and output tokens, the month item,
cache hits, credits, and context, in that order. If the billing period is
unknown, use the local month. Show the moon two spaces before context usage. The moon cycles
once a second in the accent color while Pi works and rests on a dim new moon
when idle. The Nerd set uses every other one of the 28 moon phases, so the
footer redraws 14 times a second: each redraw makes Pi rescan the whole
transcript. The text set uses
`◐ ◓ ◑ ◒` when working and `○` when idle. Pi still handles Esc and shows its
compaction and retry notices.

The agent dock shows one row for running, waiting, queued, and paused agents. One live agent keeps its role, name, turns, and elapsed time. Multiple live agents show a separate waiting count before the role groups. Role names and counts are italic and use the same role color. Decision and status links are right-aligned and compact before role groups are dropped.

Click the agent summary or use `/agents` to open the covering table. The table puts live runs first and lists waiting separately from running and done. Waiting rows use a static question mark. Finished rows remain while the store retains them. The arrow keys select a row. `Enter` swaps the table for the run view inside the same cover. The child transcript scrolls above a separate composer and usage footer. An owned waiting run with a live pipe keeps its reply and stop controls. `Esc` clears any draft before returning to the same row.
The `/agents` views and run cards use the same role colors. Worker uses the
session accent, which defaults to Spider blue (`#82aaff`). The default colors
for the other roles are reviewer `#ffb86c`, scout `#8be9fd`, planner `#c792ea`,
watcher `#ff92df`, and all other roles `#d6acff`. When a non-blue session accent
matches or is perceptually close to another role's color, that role uses Spider
blue instead. The role word and running mark use the resolved color; finished
marks keep their status colors. The stock robot pulses from dim to the role
color and back in 1.8 seconds. With `ui.spiderGlyphs` enabled, a patched font
shows eyes looking left and right, then blinking. Run IDs stagger the motion.
Text mode uses a pulsing `◇` while running. See [Patched Nerd Fonts](guide/configuration.md#patched-nerd-fonts).

## Overlays

Full screens and overlays such as `/ledger` and pickers use the active theme, a subtle heading rule, spacing between groups, a context line, and a footer with key hints. The `card()` frame is for standalone views only.

Covering overlays hide visible transcript images while they are open. Pi draws the images again when the last covering overlay closes.

`/color` previews the accent in a full-height left overlay. Use an `██` swatch,
name, and hex value on each row. Highlight the selected row with 8% white over
`#161618`. Use Pi's `│` track and `┃` thumb when the palette needs to scroll.
The picker changes `accent`, `borderAccent`, and `customMessageLabel`. Role
colors follow the preview as described above. Status, thinking, syntax, and
neutral background colors stay unchanged.

## Tests

`packages/host/src/__tests__/card-rules.test.ts` checks tool and notification
cards at several widths in both icon styles and expansion modes. To save the
gallery, set `SPIDER_CARD_GALLERY` to a file path and run that test.
