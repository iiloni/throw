# 0012: The task's side column

Status: accepted (2026-11-19; expanded pane and workspace 2026-11-28; writing beside the
thread 2026-12-12)

## Context

The desktop task pane stacked everything in its card: title, tags, description, subtasks,
then comments and history. A wide pane spent its width on long description lines while the
subtasks sat a scroll away. Catch's split view gives a wide note pane a column beside the
card for the note's tags, files and link previews, and keeps them below the text in a
narrower one. Throw's task pane already follows that split view (its toolbars, its card and
the dock below it), so its extras follow the same pattern.

## Decisions

**A wide desktop pane has a side column for the task's extras.** It is a fixed 256 px
(`w-64`) column, 12 px beside the card, with its own scroll area, and like the card it stops
above the dock. It holds the task's tags, then its subtasks with their slot to add one, then its relations
(2026-11-22). It is
the place for later extras such as link previews and media: each is one more block in
`TaskColumnFrame`'s children, in order, with its inline copy folding in the main column
(`Fold`). Comments and history stay in the main column, below the description; on narrower
panes and phones, relations live in a third **Links** tab beside Comments and History, which
animates smoothly in and out of `SegmentedTabs` on `springs.pane` as the pane crosses 620 px.

**The pane must be at least 620 px wide** (`COLUMN_MIN` in
`components/TaskDetails/taskColumn.ts`). Catch waits for 700 px (`SIDE_LINKS_MIN`), but
Throw's pane stops at 62% of the board beside the navigation. That is about 640 px on a
1280 px window, and under 700 px on most laptops, so Catch's value left the column out of
reach where a stacked pane was already plainly too wide. At 620 px the card keeps 352 px
beside the column, more than the narrowest pane (340 px). The pane opens at 440 px, so the
column waits until someone widens the pane for it. Narrower panes and phones (ADR 0009) keep
the stacked layout.

**It shows only when there is something in it.** A task's first tag, subtask or relation
springs it open and removing the last springs it shut. While it is open, it includes an
inline “Link a task” slot (and “Link to GitHub”, ADR 0017) beneath its relations; while it is shut, “Add subtask” stays inline
below the description and “Link a task” remains reachable from the dock's More panel (and
from the Links tab on narrower panes and phones). The card narrows or widens on the spring rather than
jumping. A subtask added there opens as a task of its own, and its parent shows the column
when Back returns there. A new extra goes straight to the open column rather than showing
inline first. The column stays mounted while it is shut, inert and hidden from assistive
technology, so the last removal can animate it shut.

**Both endpoint layouts are chosen before anything moves.** Two progress values drive it,
as Catch's do: `layout` (the pane's width has crossed the breakpoint) and `shown` (there are
extras). Their product opens the column. The card reserves the column's space on that spring
while the inline copies fold away from their measured height and fade. The column fades in
over the room being made, with opacity mapping 0 → 0.3 → 1 to 0 → 0 → 1. Its content keeps
its full width throughout. Dragging the split handle across the breakpoint springs `layout`
the same way, so nothing stretches and then snaps. The springs (`springs.pane`) advance by
painted frames (`animateSteadySpring`), start once the frame that changed the layout is
painted, and continue from their current value when reversed. Reduced motion changes the
layout immediately. Opening a task lays it out at once. Its extras spring only after its
tags and relations have loaded, so switching tasks, or going back to a parent, does not replay the
column's entry.

**One copy can be reached.** During a transition both copies are drawn. Only the
destination is interactive: the other is `inert` and `aria-hidden`, and at rest it is
unmounted. The column is a complementary landmark labeled “Task sidebar”. It follows the card
in the DOM, so focus moves from the card's content to the column, then to the dock below
both. Focus returning from a subtask lands on that subtask's card in whichever copy is live.

**An expanded pane takes the board's width (2026-11-28).** As Catch's “Expand note”, a
button beside Back (and `F`, the `expandTask` shortcut) grows the open task over the whole
board, docked search included, and gives it back. It is a device preference
(`useTaskPaneExpanded`), so the next task opens expanded until it is collapsed; Escape and Back
leave an expanded task as they leave a split one, after the dock's panels and menus have taken
theirs. The pane keeps its split width in the row and reaches over the board by a negative
margin (`OpenTaskPaneFrame`), on `springs.pane` by painted frames (`animateSteadySpring`) once the
toggling frame is drawn; a reversal continues from where it is, and reduced motion, or a pane
opening or closing, jumps it. The board fades as it is covered (`BoardUnderPane`), stays
mounted and laid out for the split, is inert while expanded and is not drawn once covered, so
collapsing finds its columns, scroll, rails and compact layout (`CompactSplitBoard`) as they
were: expanding never changes the board's resting width, so it never starts a `LayoutMorph`.
The split handle fades and is out of reach while expanded. The task lays out for the width it
is going to (`TaskPaneWidthContext`), so the column and the workspace below spring across their
breakpoints on the same spring as the pane, and opening or closing an expanded task slides it
rigidly at its expanded width. The prototype's mock task never expands.

**A very wide pane is a workspace (2026-11-28).** From 1200 px (`WORKSPACE_MIN`), which an
expanded pane reaches on a 1366 px laptop and up, comments and history leave the card for an
activity pane of their own at the far side, beyond the column: 30% of the width, between 360
and 560 px, with its tabs above its own scroller (`TaskTimeline`'s `pane` variant, where one
panel is always open). The description and the conversation can then be read side by side.
Narrower expanded panes (a 1280 px window, a foldable, a small tablet) keep the card and column
across the full width. The card stops at 840 px (`CARD_MAX`), a comfortable measure for the
title and description; past it the whole task (toolbars, card, column, activity pane and dock)
stops growing and stands centred, rather than stretching lines across a monitor. The cap comes
in continuously as the layout settles (`workspaceMaxWidth`), so nothing jumps to it. The
workspace is laid out as the column is: both endpoints are chosen first, the card reserves the
pane's space on `springs.pane` while the inline copy folds (`Fold`) and the pane fades in over
the room being made (0 → 0.3 → 1), and only the destination copy is mounted at rest,
interactive and answering the task's keys (`active`); a comment being written is shared by
both copies, and its draft is kept as ever. The activity pane is a complementary landmark
labeled “Task activity”, after the column in the DOM.

**The activity pane reads from its latest comment (2026-12-15, THR-282).** Comments open
scrolled to their end, where the latest comment and the prompt are, on opening a task, switching
tasks and turning back from History; History, newest first, opens at its top. The thread keeps
to its end while it rests there, as comments sync in, the composer opens and the pane springs to
its width, and lets go once the reader scrolls away. A comment a notification asked for, the
comment being answered and a history entry are shown instead. The pane, a comment written beside
it and the desktop card fade out at an end with more beyond it (`ScrollArea`'s `edges`), a fade
rather than the phone's blurs, which would draw lines across the comment cards.

**A comment can be written beside the thread (2026-12-12, THR-254).** Answering a long comment
in the activity pane meant scrolling between it and the composer below it. In a workspace the
composer has a toggle beside Cancel (and `Mod+Shift+F`, the `commentBeside` shortcut, which also
starts a comment there from the task) that moves it into a pane of its own beyond the thread, as
wide as the thread (`sideReplyLayout` in `taskColumn.ts`): the thread keeps its width and its
scroll, the comment being answered is brought into view and marked there, and the reply banner
shows it again. The column steps aside for it (its extras wait there, inert, rather than folding
back into the card), the task grows into the margin a centred workspace leaves in the pane, and
only then does the card narrow, to no less than 400 px (`REPLY_CARD_MIN`); past that the new pane
narrows instead, to the thread's narrowest. It is laid out as the workspace is, on one progress
value (`useSideReply`) springing on `springs.pane` by painted frames, which the column's space, the
activity pane's width and the workspace's cap all read: the pane fades in over the room being
made (0 → 0.3 → 1), and reduced motion switches at once. The thread's prompt leaves a note that
collapses the pane and brings the comment back below the thread. Each place mounts its own editor from the draft
(`lib/commentDrafts.ts`), so the text and the comment replied to carry over, the caret lands at
the end of the text, and an editor fading out (a comment just sent) is never written to. The
choice is a device preference, as expanding is: the next comment opens beside the thread while
there is room. A pane narrowing below the workspace brings the comment back into the card, and
widening again returns it beside the thread; sending or cancelling folds the layout back.

## Consequences

- Phone layouts and the prototype board are unchanged.
- Later extras (link previews, media) join the column; the activity pane is for the task's
  conversation and history.
