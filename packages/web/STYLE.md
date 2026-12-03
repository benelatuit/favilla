# Favilla interface style

The interface is a drafting room in a machine shop. It should read as one calm, precise instrument: the
same hand in every corner, nothing that looks like a stock web widget.

## World and materials
- **Board**: the drawing board under everything. Sidebar, title bar and side panel sit on it
  (`--board`, cold-pressed board texture).
- **Vellum**: the sheet the conversation is written on (`--paper`, hot-pressed vellum texture, relief 0.18:
  felt up close, never speckle at reading distance).
- **Plates**: raised, flat sheets for things you act on: the composer, user messages (work orders),
  menus, dialogs (`--sheet`, no texture). Their tints: `--sheet-2` for highlight in lists and for inline
  code; `--sheet-3` for tracks and disabled fills. Tables are ruled, never boxed or shaded.
- **Wells**: code, terminal output and diffs sit in a well a shade darker than the paper, in every theme
  (`--code-bg`).
- **Inks**: graphite for text (`--ink` … `--ink-4`): ink and ink-2 for what is read, ink-3 the lightest ink
  any text takes (WCAG AA on every surface of its theme), ink-4 for marks only (rails, ticks, gutters,
  placeholders, what is disabled). Blueprint cobalt for what is active or chosen (`--accent`, the only
  accent; never decoration: a folder's mark, an icon at rest and the composer's focus edge stay in ink),
  green ink for additions, red pencil for removals, amber for warnings.
- **Veils**: hover and press are the theme's own ink at 6% and 10% (`--hover`, `--press`).
- Textures come from `design/favilla-materials.easel.yaml` (Easel). Nothing else is drawn in code.

## Light
One light from the upper left. Plates catch it on their top edge (`--highlight`) and cast a short shadow
right and down in the ink's hue (`--shadow-1` for resting plates, `--shadow-2` for floating ones); fields
are pressed in (`--inset`, dark in every theme). No glows, no gradients on surfaces.

## Type
- IBM Plex Sans for interface and prose, IBM Plex Mono for code, paths, counts and keys. Chinese falls
  back to the system UI face (Microsoft YaHei UI, PingFang SC).
- Sizes, and no others: 11.5 meta (`--fs-xs`), 12.5 secondary (`--fs-sm`), 13.5 interface (`--fs-ui`),
  15 prose (`--fs-body`), 17 titles (`--fs-title`), 20 a figure read at a glance (`--fs-display`), 30 the
  welcome title (`--fs-hero`). Code that is read (blocks, terminals, diffs, search results) is 12.5; a command
  quoted beside a step's words, and the last lines of one still running, 11.5; inline code is 0.86 of its line.
- Weights 400, 500 for labels, 600 for titles. Numbers that change use tabular figures; prose and tables
  use lining figures in every face.
- Shortcuts are written, not drawn: their keys as plain characters in ink-3, never key caps.
- Sentence case everywhere; no tracked capitals. Technical names (models, effort levels, flags, paths)
  stay exactly as the tools write them.

## Shape
- Radius scale: 4 (keys, inline code, small marks), 6 (rows, menu items), 8 (buttons, inputs, plates
  inside the timeline), 12 (composer, dialogs, menus). Nothing is round except spinners and the
  window-controls' own buttons.
- Hairline rules (`--rule`) separate; `--rule-strong` outlines controls.

## Components
- Title bar: 40 px on the board, one sheet of texture with the docked sidebar and panel under it; the window
  buttons (drawn by the system on Windows) take its right end in the board's colour. It follows the columns
  below: with the sidebar docked open, the lead (sidebar button, mark, name) is as wide as the sidebar and the
  place (folder / session) starts 16 px into the paper; over a docked side panel the tools take the panel's
  column. Search is a field pressed into the board; on a phone only its glass is left, as a plain button.
- Tool calls form a process line: a thin rail with one mark per step; exploring steps (reads, searches,
  plain commands) fold into one line once the turn is over; edits always stay visible.
- Composer: a resting plate (`--shadow-1`); what opens from it floats. Its text, attachments, waiting messages and
  the bar's first glyph share one left edge, 16 px in. Attachments stand in one row 48 px tall (pictures, long
  pastes, elements pointed at), each with its remove mark inside its top right corner, shown on hover or focus and
  always under a finger. Waiting messages are plain rows above a hairline. The send is the bar's one filled square,
  flat; with the connection down it waits, the text stays, and its tip gives the reason the title bar shows. A
  session this window only reads keeps the composer's outline, empty, with the reason inside.
- Menus, selects, tooltips, confirmations and the context menu are the app's own; no browser or system
  widgets inside the window. Toasts come in centred under the title bar, over no control.
- Icons are the app's own, each drawn once in `design/icons/draw.ts`, which writes `components/glyph-paths.ts` for
  the app: a 256 grid, a 16 line with round ends and joins (24 for bold), frames at 24 and 232 with corners of 8 so
  that a line's ink stops 16 in from the edge, and every dot a square spark, the pixel the app icon and the effort
  ember are drawn in. Each is a body, its marks, its other lines and its sparks: regular draws them as lines, bold
  thickens the line for a mark beside small type, fill makes the body solid with its marks cut out of it for a state
  read at a glance, duotone washes the body in its own ink. A solid icon weighs no more than the ones beside it: plan
  mode's compass fills its needle and keeps its dial a line. Five sizes: 11 and 12 inside a line, 14 in small
  controls and beside small text, 16 in rows, menus, tabs and buttons, 20 for an empty panel. A line grows with its
  icon, so two sizes side by side are two weights of line. A new icon is drawn into draw.ts on the same grid, written
  out by running it, in the shortest spelling of its paths (`--check` says whether the app's file is current), and
  checked on a sheet beside its neighbours (`design/icons/shoot.ts`), never taken from a library.
- Focus: one at a time, one look per kind of thing. A control (button, link, tab, a row of a nav) shows the accent
  ring, only on `:focus-visible`. A field shows its edge in the accent line and its caret, no halo. A list or menu
  lights the row the keys or the pointer are on (`lib/focus.ts`): none when it opens by a click or with an empty
  search, the chosen row when it opens from the keys. A surface that opens with a search puts the focus there where
  there is a keyboard (a fine pointer), so typing filters at once, and nothing else on it looks focused. What is
  current or chosen (the current page, model, tab, a checked row) is marked the quiet way: ink and weight, a check,
  the accent line under a current tab; never a plate, a ring or the lit row's wash. The current session in the
  sidebar keeps its sheet, since nothing else there opens with the focus.
- Spacing: a 2 px grid inside controls; 4 px steps between blocks (4, 8, 12, 16, 24, 32, 40, 48).
- Motion eases out on one curve (`--ease`, an ease-out quint) and stops for `prefers-reduced-motion`: 120 ms for
  a change of state (`--fast`), every control the same way; 200 ms for what appears (`--slow`); 1.6 s for a mark
  that fades (`--linger`). Only `transform` and `opacity` animate, so motion never lays the page out again.
  Menus and popovers open from the side they hang on (down from a control above, up from the composer); a docked
  sidebar or panel slides in 10 px from its own edge and closes at once. Lists moved through with the keys light
  their rows at once. What streams in never animates, and what is already there does not animate again when a
  session opens.
- One place moves at a time (`lib/stir.ts`). While a step runs, its own icon moves and nothing else does; with no
  step running, the turn's pen at the end of the conversation; any other pen only when nothing else is under way.
  Of steps running together the newest moves, once it has run half a second, so a quick read never takes the
  motion; with nothing else to move where it is (a sub-agent's sheet, whose moving line gives way to the step), at
  once. The motion is handed over: the one moving eases back to its still icon before the next starts from its
  own. An open sheet or dialog owns the motion and the page under it rests. A pen at rest lifts its ink and keeps
  its ruled line; a step at rest is its still icon in the accent.
- A step's motion (`components/tools/motions.ts`) is its icon's own parts moving, by transform and opacity, on the
  pen's beat of 1.8 s, and it passes through the still icon once a beat: it starts there and stops there. Each tool
  has one action, what it does, grown from the shape of its icon: a stroke drawn by a wipe, a part that travels
  and comes back, a part that turns on its pivot. No motion adds a word, a colour or a shape the icon does not
  have, except a passing line (the read's sweep) that is gone at rest.
- A user message keeps its actions (copy, edit) under the bubble's right edge, shown on hover and focus,
  and always on a touch screen, as are an answer's actions.
- Phone layout (`lib/layout.ts`, `styles/simple.css`): below 860 px a device picks simple or full, and a touch
  screen or a paired phone starts on simple. Simple is a 52 px bar and one page: the list of sessions (those that
  need the user, then those at work, then by day, in sheets with hairlines between 56 px rows) or one conversation
  with a back button. The composer keeps attach, model, effort, the context gauge and send or stop, and the plan
  mark while plan mode is on (the bar's menu turns it on); approvals, questions and plans answer in the timeline as in
  the full layout. The bar's menu and the settings switch back.

## Themes
A theme is one file of colour variables in `src/themes` plus its textures in `src/themes/assets`.
Page styles use only the variables, so a new theme is a new file, not an edit.

- **Drafting** (`drafting.css`, the default light) and **Night shift** (its dark): vellum on a steel board, cobalt.
- **Daylight** (`daylight.css`, light): the common white interface, white paper and plates, a light grey sidebar,
  thin cool grey rules, one blue accent, no texture.
- **Porcelain** (`porcelain.css`, light): a blue-white glaze, smoother than vellum, a deeper cobalt.
- **Plain** (`plain.css`, light): neutral greys with no tint, flat white paper on a matte board, the accent is the ink.
- **Kiln** and **Kiln at night** (`kiln.css`): by day a flat warm paper close to Solarized Light, a slightly deeper
  board, slate ink, fired-clay accent, no texture; at night unbleached paper texture on a dark board. Prose in the
  sans, titles in a book serif.
- **Clear sky** and **Night flight** (`sky.css`): the phone desk's notebook. Pale sky-blue paper with its fibres on a
  deeper blue board, navy ink, one steel-blue accent; the sent message is the one blue-washed plate (`--user-card`).
  At night the same in navy under a lamp.
- **Lampblack** (`lampblack.css`, dark): near-black surfaces one step apart, ivory ink in four strengths, no
  texture; the accent is the ink at full strength, so colour appears only where it means something (additions and
  removals, a check's outcome, amber for what waits on the user).
- **Gesso** (`gesso.css`, light, Lampblack's pair; `lampblack-auto` follows the system): warm chalk-white surfaces one
  step apart, soot-black ink, no texture, the ink as the accent, low-chroma code. Warmer and quieter in code than Plain,
  and without Drafting's vellum, steel and cobalt.

A new theme also gets its window colours in `packages/desktop/src/main.ts` (`BARS`), its name in the settings and
the command palette, and AA contrast for ink-3 on every surface.
