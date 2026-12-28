# The task view: where the code is

A map of the task pane and screen, comments, mentions, references, relations and link previews.
[The index](README.md) says how paths are shortened.

Behavior: `docs/spec.md`, "The task view" and "Relations". Fields and write rules:
`docs/data-model.md`. Decisions: ADR 0012 (side column and workspace), 0020 (link previews), 0022
(comment reads). Tags: `docs/tags.md`.

## Task actions and the task pane

Task actions live in `apps/web/src/lib/tasks.ts` and `statuses.ts`. The task pane edits fields and
text-only BlockNote descriptions (a touch screen formats from Catch's `FormattingBar` in the dock,
through `DescriptionEditor/editorControls.ts`), keeps recoverable description drafts, and opens
subtasks through the board's existing `openTaskId`. Catch's floating undo/redo
(`components/HistoryToolbar`, from the description's `editorControls`) sits beside Back in the
desktop header and above the dock on a phone.

## Jumping to a thread's end

`components/ScrollToBottom` offers a jump to a long task's end while it is `END_FAR` out of view:
above the dock on a phone, and in the corner of the desktop card and of the workspace's activity
pane (THR-283), whose jump holds the thread at its end again. It steps frame by frame toward the
end as it stands, so content growing under it never leaves it short (`scrollToward`).

A comment just posted is brought into full view the same way, in whichever scroller holds the
thread, from below it or beside it (`revealPosted` in `TaskTimeline.tsx`, THR-300): it aims at
where the card and the prompt come to rest, so the thread travels once and never steps back, keeps
the composer's room until its swap takes it over and turns the scroller's anchoring off meanwhile,
so nothing above drops, and follows the card taking its editor and the dock and keyboard going
until the view holds still. The composer (`Swap` in `Comments.tsx`) never folds ahead of the card
opening: a thread shorter than where it is scrolled to would drop.

On a phone the undo buttons and the jump both step aside while a drawer page covers the screen's
foot.

## Phone screen and desktop pane

A phone task scrolls the full screen height under its floating Back and trash toolbars, and
Catch's `page-top-blur` / `page-bottom-blur` scrims blur its edges while there is more that way
(`useScrollEdges`).

As the phone's keyboard comes up, a focused editor moves its scroll area in the keyboard's own
frames (`DescriptionEditor`): a task resting at its end rides the keyboard, another only makes room
for the caret.

The task's real content is supplied by `TaskContentContext` at the project-board boundary; the
prototype keeps its mock content. On a phone the same boundary hands the shell's drawer the open
task's dock and pickers (`TaskDetails/TaskControls.tsx`); the desktop pane docks them below the
task's card, as Catch's split view does (`TaskDrawer`).

A desktop pane at least 620 px wide moves the task's tags, files and subtasks to a side column beside the
card while it has any (ADR 0012, `TaskDetails/TaskColumn.tsx`); its web link previews join it
there. Files on tasks and comments are `TaskFiles/` ([attachments](attachments.md#the-components)).

Both places hold BlockNote back until they have opened. Read-only text (a thread's comments) then
takes its editor one painted frame at a time, text in view first and the rest when the page is
idle, showing its `DescriptionPreview` until then (`useEditorTurn` in
`DescriptionEditor/editorTurns.ts`, THR-284). A comment keeps its editor
when the server's copy arrives, and takes a new one when its text or an agent's color changes (its
key in `TaskDetails/Comments.tsx`, by `lib/canonicalJson.ts`).

## The expanded pane and the workspace

Beside Back, Catch's expand button (and `F`) grows the desktop pane over the whole board, which
stays mounted, inert and laid out for the split beneath (`BoardUnderPane`, `OpenTaskPaneFrame`),
so collapsing never re-lays it out or starts a `LayoutMorph`.

A pane 1200 px wide or more (an expanded one on most monitors) is a workspace: comments and
history move to their own scrolling activity pane beyond the column (opening Comments at their
latest, THR-282), the card keeps an 840 px measure and the whole task stands centred past that
(`useTaskWorkspace`, ADR 0012).

In a workspace the composer's toggle (or `Mod+Shift+F`, `commentBeside`) writes the comment in a
pane of its own beyond the thread (THR-254): the column steps aside, the card narrows (to
`REPLY_CARD_MIN`) once the workspace has grown into its margin (`sideReplyLayout`), and the
comment answered is marked and kept in view in the thread. The choice is a device preference
(`throw-comment-beside`); the draft and reply move between the two places through
`lib/commentDrafts.ts`. `TaskDetails` holds which task the composer is open for and lets an empty
reply go as it closes: the timeline's copies come and go under an open one.

## Moving between parents

A task moves between parents from its More actions (`promoteSubtask`, `nestTask` and the
`parentCandidates` picker in `TaskDetails/ParentPicker.tsx`) and, on desktop boards, by drag: a
single card held over another's middle sets `DragState.nest` (`nestAt` in `Board/drag.ts`, checked
by `canNest` in `Board/model.ts`) and drops in as a subtask, and a subtask row dragged out of its
parent's underlay (`pressSubtask`, `data-drag-root`) is promoted where it lands.

An open parent completes when its last open subtask leaves and one not in the trash is done
(`apps/server/src/lib/parentAutoComplete.ts`, in the write's own transaction, for devices, MCP,
purges and status rules). Task rows held together are locked in id order (`lockTasksInOrder` in
the server's `lib/taskWrites.ts`), before any webhook is queued.

MCP changes a parent with `update_task`'s `parentId` (`parentChangeOf` in `mcp/write.ts`).

## Task references

Descriptions and comments draw `#KEY-N` task references as links over their plain stored text, so
Markdown and MCP keep `#KEY-N` (`lib/taskReferences.ts`; the server's `mcp/markdown.ts` leaves `#`
unescaped before one). The app route's `TaskReferencesProvider` indexes the synced tasks
(`TaskReferences/referenceIndex.ts`) and `LazyDescriptionEditor`'s `referencesFor` names the task
whose text it is; the editor decorates with `DescriptionEditor/taskReferencePlugin.ts`, offers
tasks after `#` (`DescriptionTaskMenu.tsx`) and shows `TaskReferenceCard` on desktop.

## Link previews

The web links in a task's description and comments preview after its GitHub links (ADR 0020):
`taskLinks` in `@throw/shared` (`links.ts`) reads them, `lib/linkPreviews.ts` pairs them with the
synced `link-previews` rows (a background collection) and leaves out pull requests and issues the
task already links, and `components/LinkPreviewCard` draws them on the site's hue
(`[data-link-tint]`). The server's `linkPreviews` worker fills rows that task and comment writes
queue (`trackLinks`), or that an open description's draft requests as it is typed
(`useRequestMissingPreviews`, `POST /api/link-previews`), fetching through the webhooks' address
policy, and serves the resized images from `/api/link-previews/assets/:hash` without a session.
`LINK_PREVIEWS=false` stops fetching; sharp is the image's one native dependency (see the
Dockerfile's deploy).

## Comments and history

The activity log syncs to devices and comments are built (`lib/comments.ts`), with a timeline
query in `collections.ts` and the task's tabs in `TaskDetails/TaskTimeline.tsx`. The History tab's
newest-first rail is `TaskDetails/TaskHistory.tsx`, worded by `history.ts`; comment cards, their
list motion, the composer prompt and the menu of a card's actions are `TaskDetails/Comments.tsx`.
A right click opens that menu (THR-282), and so does a finger's long press (THR-323), which adds
Copy text (`lib/blockText.ts`: the words as read, not Markdown) because a finger then selects no
text in a comment. The card goes by the pointer that last came to it (`data-pointer`), not by the
device, and a hold on a link, button, image, mention or task reference opens no menu
(`leavesHold` on `ContextMenuTrigger`).

The timeline marks a task's comments read while its Comments tab shows them (`useMarkCommentsRead`
in `lib/commentReads.ts`), in the device's own record (`lib/commentsSeen.ts`, whose `since` is
where that device began reading) and, behind the `commentReads` capability, in the synced per-user
`comment-reads` shape (`task_comment_reads`, ADR 0022), written through the outbox to the
monotonic `POST /api/comment-reads`. A task is read up to the later of the two (`seenAt`), and a
device shares its earlier record once (`shareCommentsSeen`).

Emoji reactions on comments (`comment_reactions`) sync as their own collection and are toggled
with `toggleReaction`; their pills and quick-set picker are `TaskDetails/CommentReactions.tsx` (a
popover on desktop, in place on a phone), shown behind the `commentReactions` capability. They
write no history, change feed or webhooks; MCP adds and removes them with `add_comment_reaction` /
`remove_comment_reaction` and lists them on `get_task`.

A comment can reply to another on its task (`comments.reply_to_id`, cleared when that comment
goes; `addComment`'s `replyToId`, behind the `commentReplies` capability): the list stays flat,
each reply opening with a quote that jumps to its comment, and the composer's reply banner
(`TaskDetails/CommentReply.tsx`; the target is kept beside the draft in `lib/commentDrafts.ts`).

## Mentions

A mention keeps who it names: a link to `throw-mention:<kind>:<id>` in the body (a member's user
id, or an agent's id from `agents`, which a person's MCP tokens of one name share), shown with
their name now (`mentions.ts` in `@throw/shared`, used by both apps; `withMentionNames`). Comments
draw them with `DescriptionEditor/mentionPlugin.ts`, which also lets the editor keep and not
follow those links, and offer them after `@` (`DescriptionMentionMenu.tsx`) under `MentionScope`
(`LazyDescriptionEditor`'s `mentionsIn`), from `GET /api/workspaces/:id/mentionables` kept per
device (`lib/mentionables.ts`). MCP's `add_comment` takes `replyToId` and links typed `@Name`s
(`lib/mentionables.ts` on the server); `get_task`, `list_changes` and comment webhooks report
`replyToId` and `mentions` (`mentionsYou` for the agent behind the calling token).

## Relations

Task relations (blocks, duplicates, relates to) link tasks across a workspace's projects: actions
in `lib/taskRelations.ts`, the pane's list, relation picker (opened inline from the Links tab /
open side column or from the dock's More panel) and card blocked mark in
`components/TaskRelations` (cards read `Board/blockers.ts`, which the prototype leaves empty).

## Tabs and notices

The task pane shows comments, server history and (on narrow desktop panes and phones, moving to
the ADR 0012 side column when wide) task links under `SegmentedTabs`. Touch screens swipe between
them with `useTabSwipe`. Refused changes have a quiet task-only notice and description recovery
links.
