# Lenslet Design System: Presentation Continuity

This is the canonical design contract for Lenslet rendering stability. It is
intentionally narrow: existing components, colors, spacing, and typography
remain the visual system. The contract governs how those components present
changing state. Feature plans may add evidence and implementation detail, but
must not weaken these rules without updating this document explicitly.

The evidence and finding IDs referenced below come from
`docs/20260718_frontend_ui_instability_observations.md`. Findings described as
evidence-gated receive behavior code only after their focused trace reproduces
the problem.

The post-remediation audit in
`docs/20260719_frontend_ui_continuity_residual_audit.md` extends the evidence
from outer geometry to descendant content and decoded pixels. That audit is
diagnostic: this document remains the durable source of truth.

The rule-to-evidence map is: R1 covers UI-01, UI-02, UI-07, UI-15, and UI-17;
R2 covers UI-03 and UI-04; R3 covers UI-06, UI-13, and UI-14; R4 covers UI-09
and UI-10; R5 covers UI-12 and the utility-surface findings UI-20 through UI-23
plus UI-25;
R6 covers UI-11; R7 covers UI-13 through UI-17 plus UI-19 through UI-23 and
UI-25; and
R8 covers UI-18 and UI-24. UI-28 follows R2 settled-identity ownership. UI-05,
UI-18, UI-24, UI-26, and UI-27 are explicitly evidence-gated by the execution
plan. R9 applies the same settled-identity ownership to every asynchronous
target-owned surface, including Metrics, Derived, Inspector, tabs, hover
preview, Viewer, Compare, and ranking.

## State and geometry rules

### R1 — Transient content does not create layout rows

Status, diagnostics, counts, selection details, cursor values, and actions must
replace content inside a permanently reserved slot or use an overlay. They must
not mount a new row that moves the control or the next card. Long content stays
available through an accessible title, description, disclosure, or bounded
internal scrolling rather than expanding a primary anchor without limit.

### R2 — One settled identity owns a browse presentation

Membership, the visible window, query-owned totals and rating aggregates, and
metric-rail readiness commit together. A target query may not publish its
empty defaults beside retained membership from a previous settled query.
Same-identity mutable annotations remain live and are not copied into the
settled snapshot.

Keep selection through pending transitions and partial pages. Once complete
membership excludes an image, remove it from gallery selection before
paint so that a later edit cannot target a hidden image. An open single-image
viewer keeps its displayed image as the edit target until the user returns.
The selected value in Metrics follows that same displayed image, even if
the new filter excludes it. Keep the last value through a pending lookup.
Distinguish a missing field from a failed lookup and a measured zero.
Show metric readings and filter bounds with up to eight decimal places by
default. Mark rounded values with ≈. Keep small nonzero scores distinct from
zero and use more digits when needed to distinguish two bounds. Preserve the
exact score for accessible descriptions, copying, editing and filtering.
Focusing a bound and leaving it unchanged must never alter the range.
Count only images with a value for that field, across the entire matching
population. When a field request fails, retain any matching verified summary
and offer recovery once at the owner of the failed request.

The gallery's score strip uses the entire filtered distribution. Preview a
score locally while dragging or stepping with the keyboard. On release or
Enter, reveal the first nearest finite score in gallery order. Keep ordered
picks in Select mode or with a multi-selection. For distant scores, hold the
prior page until the new rows, their decoded thumbnails, and any off-page
picks are ready. Escape or a failed lookup leaves the reader on the prior
page. A later focus change takes precedence over the jump.

Position jumps use the same handoff. Count from one in the current filtered
order, even when a window starts on a later page. Keep a pointer route to
the position dialog when selection controls replace the count. An open
viewer follows its existing visit order across a page boundary. Keep one
pending step if an arrow arrives before the next page. A reversal, departure
or incompatible order cancels the step. A failed page leaves the current
photo in place and allows an explicit retry.

When an edit changes the order between page requests, retain the settled
window during one refresh. Honor an explicit **Load previous** after that
refresh. If the boundary changes again, stop and offer **Retry**.

Keep locally rated photos in their original viewer positions when a
rating filter removes them from the grid. Before extending a partial visit,
check that the local edits explain the new order, including unseen rows.
If a peer reordered other photos, keep the known sequence and identify it
as **Previous order**. A failed check must allow a retry.

Use the complete matching distribution for an applied score. Changing the
sort, paging or returning to table order must preserve the same bars and
counts. Show each numeric input over the same population used for its
normalization. Apply the search and source filters before that step and
the calculated score cutoff afterwards. A draft can preview loaded rows
with a visible sample count. Omit that count while a distribution is
pending or failed. A missing input is distinct from an empty result.
**Only missing** and numeric limits are mutually exclusive for each field.
Apply that choice at the same stage as the field's numeric range. Preserve
measured zeros and never infer missing values from a failed or unknown field.
A tick may locate a sparse
selection in a histogram without changing its scale.

Wait for a changed search to confirm the pair before opening a new
comparison. When history restores an existing comparison, keep its pair
until the search settles. Close it only if the result rules out that pair.

Update the viewer link or comparison position immediately for ordinary
steps. During rapid navigation, combine history writes without delaying
the photos. Save the last step on close. Treat repeated close actions
during one history traversal as a single exit. Ignore new steps during
that exit. Discard pending writes when Back or Forward has already moved
to another entry.

In a paged gallery, check missing selected paths against the full filtered
order before promoting a new sort or filter. Use the chosen comparison order
for selection numbers, comparison pairs, labels and selection exports.
In Select mode, move keyboard focus independently of the ordered picks.
Keep Select available through a resize until the user chooses Done. Outside
Select, Ctrl or Cmd with the arrow keys also moves focus independently.
Space toggles the focused photo. With gallery focus, C opens the same
ordered picks as the Compare button, subject to the same availability checks.
Enter and the corner magnifier open the
viewer without changing the order of the picks or the range anchor. On
return, restore visible focus without scrolling to an offscreen photo.
Ratings in the viewer apply only to the displayed image.
If a rating shortcut arrives during a handoff, acknowledge that the rating
was skipped. Never queue it for a photo the reviewer has yet to see.
Respond to each arrow step in the gallery. When key repeat overtakes
Inspector reads, keep its last complete photo and details together and
disable its actions. Skip reads for intervening photos until key release
or interruption. Individual key presses still request details immediately.
In the viewer, follow single steps immediately. If a held arrow outruns
decoding, keep one complete photo visible while advancing the requested
position. Show the destination separately from the displayed position on
a sustained wait. Resume reads on release, reversal, interruption or when
movement stops. Give independent steps their own delay for loading copy.
If the selection check fails, keep the selection, block edits and exports,
and offer Retry in the gallery status line.
Never silently export only the loaded part of a selection.
Use absolute positions for gallery order when a selected image falls outside
the current page. Preserve the chosen comparison order in ZIP downloads too.
Keep an unknown dimension distinct from zero. Accept a measured size only
for the matching original and image column.

A folder export follows the chosen sort across the whole branch, independent
of view filters. Discard the export if its order changes between pages.

Folders within a single workspace and image column share one gallery.
Keep the previous folder name, tree selection, count, photos and Inspector
together while opening another folder. Allow a different destination to
supersede that request. Block edits and image actions on the retained view.
An empty folder or a failed request replaces the old view with its own result.

Refreshing the same folder in the same workspace and image column keeps the
settled gallery, Inspector and drafts visible until the new membership and
decoded images are ready. Block edits and exports while membership is uncertain,
and reload changed media even when its path stays the same. If an editor
temporarily loses focus while selection is checked, preserve its draft,
text selection and undo history. Restore focus before unlocking the editor
unless the user has moved elsewhere.
In an unfiltered folder, a peer rating alone cannot remove a photo. Keep a
single-image editor usable while the order settles. While an editor has lost
focus temporarily, its keys must never become gallery shortcuts.
If a peer removes a photo from the edited selection, move the typing focus
to a selection change notice. Keep keystrokes away from the remaining photos
until the user presses Escape, tabs away or chooses another control.

An edit between initial reads and live subscription belongs to the current
review. Replay from the position observed before browsing. After an interruption
that exceeds the server history, refresh visible data and expire inactive
windows and counts together. Keep the current presentation through this check.

Treat acceptance and saving as separate states. Keep each pending edit until
the server confirms it is durable. When reopening the same writable gallery,
reconcile outstanding edits with the latest values. Offer an explicit choice
for recovered changes and competing edits. Never replay a recovered write
automatically or carry a draft to another workspace or image column.
Keep the names of all affected fields visible with the decision controls
while the values scroll. A decision applies only to those conflicts. Keep
independent changes when a peer retracts a conflicting edit.
Changing the shared image column requires permission from the server.
Bind an annotation decision to the photos, values and affected edits shown
when the press starts. If a peer changes the rating, revises the conflict or
another failure joins the batch before release, wait for a new decision.
An unrelated change to a note must not cancel an ordinary rating.
Group repeated decisions only when both the saved and proposed values
match. Lead with the differing text, preserve meaningful whitespace and
allow inspection of the full values and paths. A double activation must
never act on a second group that just replaced the first.

Rating choices count all images matching the current scope, search and other
filters, across every page. Choosing one rating leaves the alternatives
available. The gallery total and membership include the rating filter.
Keep known counts visible when toggling ratings. Omit unavailable counts
until the corresponding scope settles. Never report a partial page as the
total or turn a pending count into a zero.

An acknowledged rating can remove a loaded photo immediately when its new
rating fails the filter. Remove its selection, position and contribution to
the total, histogram and category counts in the same presentation. Refill
the last page in the background. Retain the settled result when a contribution
is unknown, the photo is outside the loaded window, a formula may change
other scores or re-centering a window could bring an unseen image to the
front. Decode the replacement row before showing its new position.

A new order starts at the top unless a selected image supplies a destination.
Keep the sort field and arrow with the visible order while the next one
loads. The reader can supersede a pending choice or reselect the visible one.
Returning to Random during a pending change restores its visible order and
seed. Shuffle requests a new seed.
Support up to four fields in a sort, including star rating and an applied score.
Break exact ties in sequence, keeping missing or unrated values last at
each step. Final ties keep the primary sort's usual order. Bind the whole
sequence to the result, visit, position, history entry and shared link.
Show the first field in the gallery. If the order is unavailable, offer
**Reset sort** in the active surface and retain the filters and open photo.
When a reader edits or clears filters at the very top of the full result set
with no selection, show the new first result. After scrolling, keep the
leading image and its offset if it survives in the loaded window. Keep a
selected image in view when it still matches.
When a local rating moves the photo to a different page, follow the new
position before returning keyboard focus. A later deliberate selection,
scroll or focus change takes precedence.
After sorting from a temporary score panel, return focus to the single
visible selection so the next arrow continues review. Otherwise restore
the opener. An arrow from a docked rating or score action can continue
from a single ready photo. Keep editing and menu keys with their controls.
An explicit keyboard jump also takes precedence when the selection status
disappears and the grid grows taller. A single-photo rating shortcut in
the grid requires that photo to be visible and ready.
When a linked image starts in a later page, use its position in the full order.
Keep the leading image in view as earlier pages arrive. In the open viewer,
keep images excluded by the reviewer's own confirmed ratings in their original
positions for the rest of the visit. Extend either end only when the surviving
images remain contiguous in the same order. An unexpected removal, insertion
or reorder freezes the visit. Label its positions **Previous order** and
identify a link into the updated results as **Copy image link in grid order**.
A page replacement during a jump does not signal a change in order.
A search, filter change or **Apply** takes
effect in the gallery. Show the updated score for the open image even if
its new position is outside the loaded page. An explicit **Sort by score**
starts a new visit at that image once its new page is ready. Retain the
previous visit during the request and on failure. Accept at most one
arrow step into the new order and discard that step on failure or exit.
If the new ranking excludes the open photo, keep it visible, show
**Outside results** and disable steps and jumps until the viewer closes
or the photo belongs to a new ranking. Once a score edit or reset
brings the photo back, restore its position and neighbors immediately.
Keep a pending position lookup distinct from confirmed exclusion.
When a keyboard retry removes the error message, restore focus to the
initiating control or a visible control in the active panel.
When the editor covers the image, close it on explicit sort and preserve
its position for reopening. Keep retry actions inside the active dialog.
Place the position and total beside the viewer arrows or the filename on
small screens. Bind **Download original** to that same displayed image,
including while viewing a compressed preview. Disable it during a handoff.
Use the full visit order, including its unloaded prefix, or the ordered subset
for a review of selected updates. Bind the position to the displayed photo
through decode, retries and page changes. Suppress an unknown position.
When a link opens a photo that no longer matches the results, show
**Outside results** only after the membership check. Offer the full-folder
link. Only offer a link into results when the photo belongs to them.

The position and **G** open the same input in the gallery and viewer.
Within a visit, seek directly to a loaded photo or request one distant page.
Preserve the original view on cancel, failure or a changed order. A complete
frozen visit still supports jumps. Never splice a new page into an incomplete
frozen visit. Focus and error recovery stay with the position input while
looking up a distant photo in the viewer.

Open a new folder at the top unless the link requests a specific image.
When revisiting a folder, restore the first visible image and its position
within the viewport, including images beyond the first page. Preserve the
row boundary when the layout is unchanged. Measure the visible offset from
the image edge so a partial row survives even when only a few pixels remain
visible. An explicit destination takes priority over a resize or page prepend
in the same frame.
For reload, Back and Forward, store that position in the current gallery
history entry. Without a selection, restore the row for the destination
search, filter or order. Each search entry also owns its starting row.
Read the current scroll offset when Search starts, even if the browser
has yet to send the scroll event or mount the destination rows.
Clearing a search in the same order returns to that row, even after reload
or another visit to the same folder. Load the window around that row and
report the full result count. Do not replay pages scrolled past in a prior
visit. Never reinstate an excluded selection. If a peer change removes the
saved image, resume at its position or the last remaining row when the
result has shrunk. A restored viewer needs the page containing its photo
so the ordinal and arrows follow the full order. When Forward opens that
photo over different gallery picks, Back restores their original viewport.
Commit the outgoing row before pushing a new entry. A fresh link starts
at the first result unless it identifies an image. Never include the row
or the selection in a gallery link. Discard a stale position on workspace
or image column changes. The gallery must still work if a browser declines
the position write.

### R3 — Pending, absent, empty, and failed are distinct

A requested target is pending until it reaches a terminal result. Pending must
not be presented as absent, idle, empty, zero, or failed. A true empty or error
state appears only when the active target settles with that result. Inspector
Metadata with autoload disabled may truthfully present `Load metadata` and
`Metadata not loaded yet.` Autoload-enabled targets may never show those
idle controls. A loaded image with only file info should identify it as
available. `Copy all` includes file info regardless of its disclosure state.
When a completed request finds no metadata, use a single status row in
place of the disclosure and its actions. Do the same for empty read-only
notes and tags. Keep the reorder handle, remember the disclosure preference
for the next image and transfer focus to the status if a focused action
disappears. Editable notes and tags keep their editors.

### R4 — Presentation-critical truth is available before paint

Validated persisted settings, viewport-dependent structure, active query
requirements, and target identity must be read by the first render that uses
them. This includes state inside lazy subtrees such as Inspector. URL and
shared-view state keep their existing precedence. An effect may perform I/O,
persist, or subscribe, but it must not restore visible state, discover a query
dependency, notify a parent of data required for the first visible render, or
otherwise repair an already-painted frame.
Keep a chosen Inspector order across changes in edit access. Without a
saved order, put Notes & Tags ahead of Basics and extended metadata for
editors. Opening a gallery alone must not store that default as a choice.

### R5 — Frequent utility surfaces are fully painted when visible

Dropdowns, menus, and other frequent utility panels must not mount from
opacity zero. Their first visible frame is opaque, clamped to the viewport, and
uses a stable trigger and content shell. Motion that remains must respect
`prefers-reduced-motion` and must not be required to understand state.
Limit feedback to the affected control. Hover and press colors can change
over 100 ms and a disclosure caret can turn over 120 ms. Show focus,
selection, values and content immediately. In Settings, reveal expanded
content on its first painted frame. Keep the summary in view and scroll
only as far as needed to show the available rows.

### R6 — App-owned controls own frequent popup presentation

Frequently used select-like controls use Lenslet's app-owned Dropdown so the
closed trigger and open surface share geometry, theme, keyboard behavior, and
ARIA semantics. Native controls remain only where the plan explicitly keeps
them or where a focused reproduction does not justify a cutover.
When a menu reflows, keep the active option visible below the search field.
If the reader has scrolled away, keep the row they were reading in view
until they navigate the options or change the search.

### R7 — Async states retain one control role, content slot, and outer shell

Pending, empty, error, and ready states for a field keep the same outer
rectangle and semantic control role. Async hydration must not replace an input
with a dropdown or a compact message with an unbounded plot. Intentional
scrolling belongs inside the stable shell. Stable geometry alone is
insufficient: ordinary refresh and navigation must not clear settled values,
hide actions, replace real rows with skeletons, or insert a mandatory loading
body before the next presentation is ready.

### R8 — Decoded media and visible labels share one identity

New labels may appear only with decoded pixels for the same resource identity.
If old media is retained while a target loads, its old labels are retained too
and the presentation is explicitly transitioning. Superseded or failed loads
cannot promote, and object URLs/caches remain bounded and retired. Retained
media keeps its presentation-owned transform and stable opacity; target
navigation must not dim, hide, reset, or refit the old pixels before atomic
promotion. Every navigable media surface decodes before reveal and respects
reduced motion.

Keep virtual row offsets precise for scrolling. Round each painted translation
to the nearest device pixel so the compositor does not blur an entire row.
A reorder may reuse a mounted, decoded thumbnail for the same live URL.
A cached URL alone does not establish that a new image element is ready.
On a return visit, reuse a detached element only if it still contains the
decoded photo for that live URL. Leave it free for the browser to collect.
If it is gone, decode a new element before revealing the photo.
When opening a panel only requests additional fields, recheck the mounted
images as the panel settles. Cleanup for an earlier window must never
discard a newer decode.
Give visible photos priority throughout a scroll. Keep a small buffer of
decoded rows on either side of the viewport when bandwidth permits. Mounting
extra rows for keyboard navigation does not grant them all network priority.
During sustained fast movement, the immediate incoming rows can share
transfer slots with visible images. Keep capacity for the current viewport
and release that lead when movement stops or changes direction.
Request a keyboard jump destination ahead of its new neighbors.
Keep the same image element and request as a row enters view. Release queued
work when a row leaves the buffer.

The grid and viewer use the same ordered paths and positions for each
result. Prepare incoming rows with the measurements that will place them
on screen. A change in width or layout calls for new measurements. Ratings,
notes and captions stay live even when row geometry can be reused.

Default to compressed previews for the magnifier and single-image viewer.
Apply an explicit quality choice before the first image request. Opening a
gallery alone must not store a quality preference.
Treat a change between compressed preview and original as a media change,
even for the same path. Promote the 1:1 label together with the new pixels.
In preview mode, hover, the single-image viewer and adjacent image requests
use display copies. An error may offer retry but must never silently request
the original. Metadata and downloads always describe or use the source.
Choose the copy for the fitted photo at the display's pixel density. A
hover transfer must also suit the viewer. Keep a suitable larger cached
copy and finish an active transfer through resize or zoom. A failed decode
must not poison a retry or evict a newer copy.

Give the selected photo the first transfer. Once it is visible, prepare
neighbors in the viewer's actual order. Keep an overlapping read alive
when it becomes the next requested photo. On a large or unknown-size source,
only prepare a compressed copy in the direction of travel. Skip speculative
viewer transfers on Data Saver and slow connections when the browser reports
them. Honor storage restrictions on every response.

The single-image viewer shares the workspace with its active tools. Compare
is modal and fills the workspace so inactive controls cannot compete with
the photos. Keep the grid, panels, export labels and scroll positions intact
underneath. After an inspection during selection, return focus to the photo
that opened the viewer if it is still visible. Otherwise use a visible grid
target. After Compare, return to a visible selected photo or the gallery
controls. A mounted row outside the viewport cannot receive restored focus.

Beside the viewer, the docked Inspector keeps the filename visible as details
scroll. Show a small preview in that heading only while the viewer has no
photo to display. Zooming and panning keep the same heading. Keep the decoded
preview ready for the gallery and for temporary panels that cover the photo.
In a temporary Inspector with one image, keep the presented filename beside
Close. When a short drawer has room for both, keep the preview beside the
filename as the annotations scroll. Otherwise the larger preview scrolls
with them. Make the full filename available in either layout.
Different rows can refer to the same source photo.
Preserve the visible detail when the preview changes size.

Direct links and peer edits may show an image from outside the current
result. Use the presented gallery path in the viewer, the Inspector heading
and Recent edits, even if a matching basename is on another page. Keep
the viewer label until the Inspector can display the path. Show it
without the leading slash. Copy the full gallery path. When a viewer label
is too long, truncate the directory first. Keep a distinguishing folder
prefix and the filename together with access to the full label. Keep
ordinary grid captions short and qualify duplicate names as needed.

Keep filenames in the viewer and Compare toolbars above 900 px when
the Inspector does not own the name. In narrower windows let the same
disclosures sit over the image. Never move zoom controls to accommodate a
different name. A comparison of two identically named images prioritizes
the distinguishing folder in each label.

Viewer, Compare and full-screen ranking use Z and 1:1 to toggle actual
size. Keep the inspected point and scale when the window changes. Snap
pixel-aligned views to device pixels. Compare fits each side independently
and applies a shared zoom factor. Name the reference side on the 1:1
control when the two fit scales differ.

In Compare, hold 1 or 2 or press and hold either image to see it alone.
Only the clipping and side indicator change. Preserve both decoded images,
their transforms and the divider position. Loading the original for the
same pair preserves a pending or active hold. Release restores the split.
A drag or pinch must never start a preview. A change of pair, focus loss
or gesture cancellation cannot leave a preview on screen.

For a new gallery order, page extension or folder, decode the incoming visible rows at their
destination before replacing a settled grid. Use the destination's selection
and scroll position for this calculation. A newly typed search supersedes any earlier
pending search immediately, including empty and failed responses that arrive
before the next request starts.

Enter or Down in Search commits the text immediately. Transfer focus to
the visible grid tab stop only after its matching results settle. Keep
the selection unchanged. New input, composition, a change of focus, an
empty result or a failure must not send focus to a previous result.

### R9 — Requested and presented identities are separate

Every asynchronous target-owned surface tracks what the user requested
separately from what is currently presented. During a compatible transition
from settled identity A to target B, the visible surface remains one complete
snapshot of A until B has the minimum data and decoded resources needed for an
atomic promotion. Labels, selector values, rows, actions, counts, control
values, media, and transforms belong to the same presented identity.

A painted frame may therefore be wholly settled A or wholly settled B. It may
not combine B's label with A's values, B's filename with an empty thumbnail,
or a target-owned loading shell with otherwise retained settled content.
Retained controls are inert where acting on A would be unsafe and expose an
appropriate busy state. Rapid A-to-B-to-C transitions may promote only C.

An incompatible source, image column, table, workspace, or session change is
a hard reset and does not retain A. A first presentation may use a stable neutral
shell because no settled snapshot exists. Empty and error presentations remain
terminal target-owned results under R3.

## Approved timing contracts

Timing tokens control when fallback or status copy may become visible. They do
not authorize clearing settled content, mounting a blank frame, hiding an
action, replacing rows with skeletons, dimming retained media, or promoting an
undecoded image. If a compatible settled presentation exists, it remains the
presentation throughout the silent interval.

- Browse presentation keeps the previously settled identity while a compatible
  target is pending. For the first 800 milliseconds, no loading copy is shown;
  after that threshold a neutral status may appear only in its reserved slot
  without clearing the retained presentation. Retained browse actions are inert
  and expose `aria-busy`. Terminal success, empty, or error commits atomically.
  Incompatible source, table, workspace, or session changes invalidate
  retention immediately. Apply the same delay to loading copy on a cold
  first visit. A terminal result can appear immediately.
- A focused gallery photo awaiting its first thumbnail gets the next free
  download slot. Reuse any queued or active transfer. Apply the same 800 ms
  delay from focus. Only that visible photo may show a loading message.
  Keep the caption space and focus in place. Allow activation once the photo
  decodes or its error appears.
- Optional local thumbnail preloading only runs beyond the ordinary lookahead
  in a settled, visible gallery. Yield to input and foreground work before
  starting another request. Let a visible photo reuse a transfer in progress.
  Keep the DOM, caption layout and scroll range independent of preloading.
- Use the same crop and display density for mounted, staged and prefetched
  thumbnails. A compact request can reuse a larger cached image. Keep
  decoded pixels and the original dimensions through a resize. Upgrade
  after the larger tile settles, with no blank frame, status change or
  downgrade on shrink. A failed upgrade leaves the smaller image usable.
- Inspector Metadata projects target-owned pending synchronously when autoload
  is enabled while retaining one complete presented Inspector identity. Fast
  requests swap directly to settled content. Neutral visible loading copy is
  withheld until 1,000 milliseconds and occupies a reserved status location;
  this exception does not change the 800-millisecond token used by other
  approved fallback suppression.
- Any new visible timing token requires explicit approval and measured browser
  evidence.

## Stable slot contract

A stable slot has an invariant outer size for its supported states. Content may
be disabled, visually quiet, replaced in place, clipped with accessible full
text, or internally scrollable. `display: none`, conditional margins, wrapping
new flow rows, and zero-height “reserves” do not satisfy this contract.

The metrics cards therefore keep card-local Clear in an always-present action
slot, remove redundant `Active:` copy, and keep histogram range/cursor guidance
in one fixed-height no-wrap information slot. Show the population once when
all images with a value match. Keep both counts legible after filtering. In
narrow panels, stack them within the category row so the value name remains
visible. Text filters keep the full input width while editing and committing.

The gallery reserves a single toolbar row for navigation, counts, selection,
sort and view controls. Search stays in that row above 480 px, including
when a shared link opens with a query. At 480 px and below, an open search
gets a separate line. Browsing, selecting and clearing a selection keep the
same image origin.

Keep Sort and Filters together at the start of the gallery, layout and size
in the middle, and Search and panel controls on the right. While adjusting
thumbnail size, show the target in pixels. Individual images can be larger
or smaller to fill a row. In Grid, choose the column count whose resulting
thumbnail width is closest to the target, subject to the minimum width.
In inspection views, group Back with Previous and Next and keep Zoom,
Fit and 1:1 together.

Reserve each folder's menu position even when its icon is hidden. Show
the icon for the current folder, an open menu, pointer hover, keyboard
focus and on touch devices. Keep the menu attached to its button as the
pane changes size. A context click opens the menu at the pointer.

The contextual filter and status line sits at the foot of the gallery. It uses no
space or tab stop when empty. While occupied it has one fixed height (36 px,
44 px for narrow or touch screens) and scrolls internally. Its presence may
change the bottom edge of the scroll viewport. The toolbar, grid origin, column
widths and leading image positions stay anchored. Compact and modal action
messages may float so users can dismiss them without leaving the current task.

Captions default to centered filenames above dimensions. Give run and
image numbers priority over the extension. Preserve the distinguishing
word or number in a group of similar field names when space is tight.
Keep the full text available to assistive technology. The single-line
preference reserves a shorter row. It applies before first paint and keeps
the visible image context when changed. The independent corner magnifier
defaults on. Reveal it on image hover or direct keyboard focus of the
magnifier button. Returning focus to the photo preserves its outline without
pinning a second magnifier. On hoverless screens, show it on selected photos
only and leave the first tap available for selection. The image menu offers
**Open in viewer** on touch devices or when the magnifier is off. Turning it
off preserves thumbnail geometry and the usual ways to open the viewer.
Keep a positive star rating with its photo in every order. Preserve the
sort value with the same photo through reordering. Never resize the caption
to show a value. Prioritize the filename and rating when horizontal space
is scarce. Where the toolbar hides the metric, keep the field name
and score together. Mark rounded scores with ≈ and retain the full value in
the accessible description. Distinguish missing scores from zero.

In an intermediate desktop window, opening the Inspector folds the default
folder pane into its rail if the two panes would take more than half the
width. Users can reopen Folders to keep both panes. Save explicit choices
only. Opening a temporary pane or resizing the window preserves those choices.
Keep a focused control through a change from docked to temporary presentation.
An open field list and its search box belong to the pane containing their
trigger, even when rendered outside the pane. Keep the active option visible
and dismiss the list when the user closes the pane.
If the control disappears, return focus to the corresponding toolbar button.
On a narrow direct link with results, show the images first. Preserve the
requested tool and its filters for the next time the user opens the pane.

In similarity results, show the seed and dataset scope with the presented
photos. Keep the originating folder for Exit and shared links. On narrow
screens, use the available toolbar space for filters and drop the sort row
from the controls drawer. A single filter clears from its own chip. Keep
similarity scores with the displayed photo across searches and history
navigation. A private search can recover from a recent in-memory result
in this tab. If it has expired, show the private search notice. Never put
pasted vectors in a URL, browser history or persistent storage.

When a panel or thumbnail resize regroups rows, keep the leading photograph
and its relative scroll position. Keep the visible selection in view if it
fits and give the active photo priority when it does not.
Follow the same rule for visible picks that stay in the loaded window
through a sort. Preserve their original selection order.
An offscreen selection must not pull the gallery back to it. If the user
reverses the resize without scrolling, return to the original scroll offset.
Adaptive rows may move a photo to another column.

Stable content slots follow the same rule. Count columns, action columns,
filename areas, async capability rows, and editable values keep their role and
footprint across pending and settled states. A neutral dash or an inert prior
value may replace content in place; removing the column or row does not satisfy
the contract.

## Visibility is not lifecycle

Switching a tab, collapsing a tool rail, closing a disclosure, or hiding a
responsive surface changes presentation visibility. It must not implicitly
discard unsaved drafts, field selection, expansion, scroll position, query
registration, or the last settled presentation. Reset occurs only on an
explicit user reset or a documented incompatible scope boundary.

When a hidden tool becomes visible, its query requirements and cached
presentation are available on its first visible frame. Mounting the tool may
not be the event that discovers active fields through a child-to-parent passive
effect.

## Accessibility and verification

Stable presentation must preserve keyboard operation, focus continuity,
programmatic names, ARIA state, and accessible full text. Color or opacity alone
must not communicate state. Reduced-motion users receive no essential motion,
and removing entrance motion must not remove focus or state feedback.

Painted browser frames are authoritative for continuity. Named card, panel, and
next-control anchors may move by at most one CSS pixel unless a ticket records
an intentional internal-scroll exception. Geometry is necessary but not
sufficient. A continuity trace must also inspect the relevant descendant row
identities and values, action presence and computed visibility, placeholder or
fallback states, control values, and media `currentSrc`, `complete`,
`naturalWidth`, computed opacity, transform, and decoded pixels.

Cold A-to-unvisited-B, warm revisit, rapid A-to-B-to-C, tab return, compatible
scope navigation, and fast/medium/slow success plus terminal empty/error are
the minimum transition matrix for a changed asynchronous surface. A one-frame
blank, false fallback, mixed identity, missing action/value, or undecoded media
promotion fails. Final-DOM assertions, screenshots after settling, and unit
tests support but do not replace a failing painted-frame trace.
