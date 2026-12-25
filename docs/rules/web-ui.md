---
paths:
  - "apps/web/src/**"
---

# The web app's interface

## Components and style

- Style with Tailwind utilities and the tokens in `apps/web/src/styles.css`. Tokens already
  handle dark mode via `light-dark()`, so avoid `dark:` variants. The tokens are Catch's;
  keep the two apps' look in step unless the spec says otherwise.
- Motion and touch are part of the product (see the principles in `docs/spec.md`). Design
  for touch first: no hover-only controls on mobile widths.
- Controls appear only when they are usable. Do not add UI that advertises capability.
- Add UI primitives with `pnpm dlx shadcn@latest add <component>` from `apps/web`; they land
  in `src/components/ui` and are ours to edit.
- Feature components go in `apps/web/src/components/<Name>/<Name>.tsx` with a
  `<Name>.test.tsx` next to them.
- Components call actions in `lib/` rather than mutating a collection (see `sync.md` here).
- A segmented control's chosen pill (`SegmentedChoice`, `ThemePicker`, `AppIconPicker`, board
  settings) is the `segment-chosen` utility: white in light mode, lighter than its track in dark.
- With several accounts signed in, browser addresses start with `/u/<n>` (ADR 0016). The
  router never sees it, but `window.location.pathname` does: compare `currentPath()` and
  build a raw `<a href>` or a full page load within the account with `pagePath`.
- The production server's content security policy (`apps/server/src/lib/securityHeaders.ts`)
  blocks scripts, frames and requests to other origins that work on the dev server.
- A production build precaches the app and checks uncached build metadata. Update prompts
  wait for drafts to close and writes to reach durable storage before activating/reloading.
  Editors must acquire `lib/useUpdateReloadBlocked.ts` while holding unsaved drafts.

## Phones

- The app draws edge to edge. Pad fixed UI with the `--safe-top` / `--safe-bottom` tokens.
  The root sets `--keyboard` through browser viewport/VirtualKeyboard tracking; the shell
  uses `--dock-*` for the phone dock.
- On a phone every sheet is the drawer (ADR 0009): one shell-owned glass surface whose
  collapsed header is the dock. Show content in it rather than adding a sheet, overlay or
  `BottomSheet`. Desktop has no drawer: use the rail, a panel sized to the window or a
  centred dialog.
- Android Back dismisses open sheets through `lib/backButton.ts` before navigating history.
- The drawer draws a screen's dock, pages and backlog in the shell (`DrawerHost`), outside the
  screen's React tree, so they read the shell's contexts. Hand forms that a `ManagementSurface`
  draws their actions as props.

## Motion

Throw moves as Catch does (Catch's `docs/decisions/0003-design-system-and-motion.md`).

- Use the presets in `apps/web/src/lib/motion.ts`, and `--ease-emphasized` in CSS. Do not
  invent durations or easings, and do not animate layout changes with CSS transitions.
- Springs keep motion interruptible: a new target picks up the current velocity.
  - `springs.snappy` (0.3 s, bounce 0.2): small controls, tab indicators, press feedback,
    icon swaps.
  - `springs.smooth` (0.4 s, bounce 0.15): surfaces changing size, the drawer, cards
    reflowing.
  - `springs.bouncy` (0.45 s, bounce 0.28): surfaces that should feel thrown or pop open.
  - `springs.pane` (0.45 s, no bounce): edge-docked panes and side columns, where bounce
    would pull them off the screen edge, and clipped surfaces changing height, where a bounce
    below the new height would cut off their content.
- `curves` (`EASE_EMPHASIZED = [0.2, 0, 0, 1]`) are for what a spring's overshoot would
  break: full-screen container transforms (`expand`, `collapse`), startup and entry settles
  (`enter`), and surfaces folding to zero (`fold`, where bounce dips below zero).
- When a change mounts heavy content or re-measures cards, start the animation after paint
  (`afterPaint`) or step it by painted frames (`animateSteady`, `animateSteadySpring`), so
  layout work does not eat the opening frames. During a continuous pointer resize (a split
  handle, a window drag), track the width directly with no spring lag, and spring again once
  it settles (Catch's `RESIZE_SETTLE_MS = 150` in `NoteGrid`).
- Keep elements mounted and animate their geometry (or FLIP them) rather than swapping
  components between layout states.
- A fade that is the whole transition (nothing moving under it, such as the board
  cross-fade) takes `curves.enter`'s 420 ms and gentle curve. The short, front-loaded fades
  under a page slide are timed to ride under its movement; on their own they read as a blink.
- Respect `useReducedMotion()`: switch in place, or fade with `curves.fade`.
- Page changes use view transitions and entry motion (ADR 0013); the task side column is
  ADR 0012.

## Before handing over

- Also run the affected E2E cases in Firefox when changing navigation/transitions, scrolling or
  fixed/sticky layers, focus/keyboard handling, or browser APIs with different engine support,
  and whenever a bug is reported in Firefox or a Firefox-based browser such as Zen
  (`docs/ci.md`, "Targeted Firefox testing").
- For visual rendering bugs, verify painted frames rather than computed CSS alone.

Maps of the code: `docs/code/shell.md`, `boards.md`, `tasks.md`, `activity.md`, `reminders.md`.
