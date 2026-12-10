# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

#### Undo
- Undo is now refused when another memory in use records the current version
  as its basis and undoing would change the name, summary or content, take the
  memory out of use, or move it where that memory can't reach. The message
  names one such memory and, if there are more, how many. Before, the undo
  went through and that memory then showed its basis had changed.
- If some memory files can't be read, such an undo is refused too, since it
  can't tell what relies on the memory; the message names the folder or file
  where it can. For a global memory, any unreadable project folder holds back
  such undos until it is fixed.
- Undoing a whole Brewing Dreams run no longer reverts its topic tidying, and
  the run report says so under its topics. Before, it also put the topic index
  back as it was before the run.
- A run counts as undone once its memory changes are, and a run that only
  tidied topics no longer offers Undo this run. Items that changed afterwards
  or are in Recently deleted show a greyed-out Undo with the reason.
- Changing only a memory's recall level no longer blocks undoing an earlier
  edit, merge, move or promotion of it, and the undo keeps the level you set.
- Undoing a Brewing Dreams run, a Work on selected… plan, an adopted Brewing
  Dreams proposal, a conflict resolved with a suggested or requested plan
  (including Undo this merge in Recently deleted) or a replacement of an old
  memory by a newer one now also stops when a memory it changed later got
  different links, basis or replacements, or was locked, as other undos
  already did. Before, these went ahead.

### Fixed

#### Symbolic links and unreadable folders
- A memory file that is a symbolic link to a missing target, for example on a
  drive that is not connected, counted as deleted: routine upkeep erased its
  history and dropped it from its topic, Brewing Dreams could save a duplicate
  of it, an undo snapshot could have its text masked for good, and
  `memory_confirm` said it did not exist. Such a file now counts as not read,
  so nothing is removed, masked or concluded from it until the link works
  again.
- Such a file also showed no warning anywhere: the To do tab had no card, the
  health score did not count it, and a chat with no other memories was told
  the memory store was empty. It now gets the same "A file could not be read"
  card as a damaged file, naming the link and its missing target, counts
  against the health score, and chats are told a file could not be read; the
  card also says you can ask the agent in a chat to fix it.
- A Global memories folder, a project folder, an archive folder or the memory
  folder itself that was a symbolic link to a missing target read as empty:
  chats were told there were no memories, and Brewing Dreams and cleanup ran
  as usual. Browse now lists it as a folder that could not be read, chats are
  told so, and cleanup and Brewing Dreams leave that scope alone until it is
  fixed (a broken archive folder holds back only cleanup).
- A project whose folder under the memory folder is a symbolic link with a
  different name was missing from the Memory page, checkups, chats and Brewing
  Dreams, and any symbolic link there, even a working one, held back history
  thinning for every memory. A link to a folder with a project marker is now
  read like an ordinary project folder. Upkeep now covers these projects too,
  so the first one after upgrading removes their memories already past their
  days in Recently deleted and thins versions the links had held back.

#### History of merged and replaced memories
- When a memory merged into another was deleted for good, its whole history
  moved under the memory it was merged into, so Details for the kept memory
  filled up with another memory's old versions, and what moved could depend on
  the order of cleanup. A merge now carries no versions over, and a memory
  replaced by a newer one leaves exactly one earlier version of it, its last
  content, or none if it holds something that looks like a secret. Details
  lists only the versions that will stay.
- When the newer memory could not be found for sure, because its project
  folder had a missing or unreadable project marker or was reached only
  through a renamed symbolic link, it counted as gone, and the replaced
  memory's version was lost once that memory was deleted for good. A working
  link is now followed, and when that folder or a link under the memory folder
  cannot be checked (a broken link, or a marker that cannot be read), the
  deletion waits until it can; a permanent delete says the memory was not
  deleted.

#### Brewing Dreams and undo
- Undoing a Brewing Dreams run that had brought back a past version of a
  memory could report it undone and drop its undo entry while the version was
  still there, when another copy of the memory could not be read. The entry
  now stays and that change counts as skipped until every copy reads again, so
  it can still be undone.
- When a Brewing Dreams run merged, corrected or created a memory and its
  session review then added a source to that memory in the same run, undoing
  that change on its own was refused and only undoing the whole run worked.
  Session review now leaves that source for the next run.

#### Undo
- Deleting a memory, even to Recently deleted, removed the Brewing Dreams run
  that had changed it from the Brewing Dreams tab, along with its undo and its
  session review drafts. Runs now stay: a group with a permanently deleted
  memory says it can't be undone, Undo this run skips such groups and undoes
  the rest, and a group whose memory is in Recently deleted can be undone once
  it is restored.
- Moving a memory to Recently deleted dropped the undo for its earlier edits,
  merges, Work on selected… plans, conflict decisions, promotions and moves,
  so restoring it did not bring the undo back. Where an undo stayed, for
  example after Brewing Dreams merged the memory away, it said the memory had
  changed afterwards. These undos now stay, and chat cards, To do, the Memory
  page, Recently deleted and run reports say to restore the memory first;
  deleting it permanently still removes them.

#### Replacing a memory
- Replacing an old memory with a newer one said the old one became an earlier
  version of it, even when the old one looked like it held a secret and only
  goes to Recently deleted. The result now says which memory replaced which
  and for how many days the old one can be restored, the hint before replacing
  says it is kept as an earlier version only when it holds nothing that looks
  like a secret, and `memory_confirm` tells the assistant which case applied.

#### Storage
- If the operation log the plugin keeps on this machine for a memory folder
  became read-only or unreadable, for example after a permission change, the
  next write deleted it and started a new one, losing the notices long chats
  get about memories changed elsewhere and the recall counts Brewing Dreams
  uses. The log is now left as it is and picks up again once it can be read
  and written; a long chat is then told that changes made in between may be
  missing from its notices.
- When a memory's history moved to a scope that already had history for it,
  any other file in its history folder, such as one you or another tool put
  there, was deleted, and a folder inside it kept the move from finishing.
  Such files and folders now move along, or stay where they are when a
  different one with the same name is already there. History moves also
  deleted any temporary file, and upkeep deleted those over a minute old, even
  while the program writing one was still running, so a save in another
  window, such as the desktop app and `dsh web` open together, could fail; a
  temporary file is now deleted only once the program that wrote it has
  exited and it is over a minute old.

#### Memory page
- After DeepSeek Harness restarted, the first visit to the Memory page could
  show "Could not read: session/writer-held: …" in every tab until the page
  was reloaded, when the browser had not saved where the memory folder is
  (first use, or after clearing site data or changing the memory folder
  setting). The page now asks again a few times while showing loading, and a
  session that stays busy is reported in the interface language with what to
  do.
- After a restart, opening the Memory page could briefly show "The data format
  changed and needs a refresh." when the session turned down the request to
  rewrite the page's data. The page now retries a few times and keeps showing
  loading meanwhile.
- To do cards and Brewing Dreams run reports said removed memories could be
  restored for 14 days, whatever `retention.days` was, whenever the data
  behind Browse failed to load. Each now takes the period from the data it
  shows.

#### Brewing Dreams settings
- Turning Brewing Dreams on or off left the conflict cards in To do and the
  health view describing the old setting until something else refreshed
  them. Both now update right away.
- If you never saved the "Which types count as important" list, the coding
  scene and custom scenes without Decision showed a checked "Decision (no
  longer in the current scene)" row you never chose. That row now appears
  only while some memory, in use or in Recently deleted, has the Decision
  type; a list you saved is shown as saved.

#### Checkups
- When two projects, or a project and Global memories, held a memory with the
  same id, a full-library checkup and the memory page judged both by whichever
  copy was newest: a project's own conflicts could go unchecked, its health
  score counted the other copy, and a key in its own copy got no To do card.
  Each is now judged by the copy it sees when checked alone.
- Ignoring an advice card for such a memory now holds for every copy of it, as
  long as the copy shown on the card is unchanged. Before, the card could come
  back on the next refresh.
- Disabling or reloading the plugin during a checkup let it keep running and
  write its results afterwards. Manual and automatic checkups now stop without
  writing, and the memory page says the plugin was disabled or reloaded.

#### Permanently deleting memories
- Permanently deleting a memory in one project erased or masked the history of
  a memory with the same id in another project if that one's file couldn't be
  read at that moment, so its earlier versions were lost even after the file
  was fixed. That history is now kept unless the other project was read in
  full and no longer has the memory.
- A memory in Recently deleted whose saved versions had all been masked could
  not be restored and was reported as no longer there. Restoring it now brings
  back its archived file.

#### Tests and tooling
- `pnpm host:smoke` and `pnpm host:contract` now run DeepSeek Harness with an
  empty home folder that must stay empty, so a running desktop app no longer
  fails them; changes to the real `~/.dsh` warn locally and fail on CI or with
  `HOST_ISOLATION_STRICT=1`.
- The test suite now runs under a throwaway home folder and fails if anything
  lands in its `.dsh` or `.agents`, so tests cannot write to your real home
  folder.

## [0.2.1-beta.1] - 2026-12-09

Upgrading from 0.2.0:

- Node.js 24.9 or later is required; Node.js 22 is no longer supported. Every
  supported DeepSeek Harness version already requires 24.9, so a working
  install is not affected. DeepSeek Harness v0.2.2-rc.1 or later is still
  required.
- Upgrade together every place that opens the same memory folder (the desktop
  app, `dsh web`, other profiles). 0.2.0 can still read and edit the folder
  and keeps the keys this version adds, but its edits keep no earlier version,
  it clears Recently deleted and undo snapshots after 14 days whatever
  `retention.days` says, and Brewing Dreams cannot see its chats.
- The first time a chat loads its memories, each memory folder gets a topic
  index under `_index/` with every memory on the unsorted page, and
  `MEMORY.md` is regenerated from it. With the default settings, the
  conversation archive used to search past conversations starts building in
  the background.
- 0.2.0 kept no per-batch checkup results, so the first checkups after
  upgrading send every memory to the model once, stopping at
  `governance.scan.tokenCap` and continuing in the next one. Instruction-file
  conflicts recorded by 0.2.0 do not point at a rule, so checkups do not clear
  them: dismiss them once they no longer apply.
- Tool changes the assistant, or anything calling the tools directly, will
  notice:
  - `force` on `memory_save` now only skips the near-duplicate check when
    creating a memory. Saving something that looks like a secret, after the
    user confirms it is not one, takes the new `allowSecret: true`; sub-agents
    can use neither.
  - A `memory_save` update must say what kind of change it is (`change`, see
    Version history and links under Added). Without it the update is sent
    back once with the memory's current content; resent without it in the
    same session, it is saved as a state change. Updates that only add links
    or move a memory to a topic need no `change`.
  - In a turn you did not open (a scheduled run, another agent or a
    sub-agent's task), `sourceMode` must be `environment-observed` or
    `agent-inferred`; other values are rejected with `not-user-initiated`, so
    such a turn cannot record a memory as something you said.
  - When reading a memory's source, `memory_source` leaves out tool calls and
    results unless called with `include: "all"`.

### Added

#### Brewing Dreams
- Brewing Dreams, an experimental background pass that tidies memories while
  no chat is running. It is off by default and turned on per scope (Global
  memories or a project, with a default set under All memories) in the new
  Brewing Dreams tab of the Memory page, which also has Run now, drafts to
  adopt or dismiss, and the list of runs. Each run lists the memories it
  changed, one line per memory in plain words (tags added or removed, before
  and after for dates or the recall level, with names, summaries and text
  shown on demand), and each change or the whole run can be undone.
  If undoing a whole run leaves some changes in place, the run says so and
  the rest can still be undone. Its section under Settings › How to manage
  sets its model, whether it asks you before changing important memories,
  which memory types count as important and its weekly token cap (2,000,000
  to 10,000,000 in steps of 500,000), and shows the last seven days' usage.
- A run starts once `brewingDreams.minIntervalDays` have passed and enough
  memories changed or new messages arrived (`minChanges`, `minNewMessages`),
  while the folders it covers have been idle for `idleMinutes` and the last
  seven days stay under `weeklyTokenCap`. It stops at its next step when a
  chat starts, including chats in other windows.
- Brewing Dreams files unsorted memories into topics, organizes the topic
  index, refreshes summaries and tags, links related memories and adjusts how
  each memory is injected, never up to Full text. It changes at most
  `brewingDreams.maxChangeRatio` (20%) of a scope's active memories per run.
  Locked memories (`locked: true` in the file, until `lockedUntil` if set)
  and memories edited after the model read them are left alone. To guide
  this it counts how often each memory is recalled, read in full, confirmed
  or corrected soon after recall; the counts stay on this machine outside
  the memory folder and hold no memory text.
- Brewing Dreams merges memories that repeat each other or each hold part of
  the same thing: one is rewritten into the combined text, and the others
  move to Recently deleted and appear in its history. Merges with a locked
  memory, a possible secret, a memory edited after the model read it or a
  combined text over 2,000 characters are skipped. Undoing a merge restores
  every memory in it, and the same merge is not proposed again until the
  type, name or text of one of them changes.
- Brewing Dreams settles conflicts and missed changes between two memories of
  a scope: it first checks the scope's new and changed memories for
  conflicts, even with automatic checkups off, reads the conversations both
  came from, archived ones included, for up to 20 pairs per run, and makes
  the older memory an earlier version of the newer one, or corrects it, only
  when your own words or a tool result back the change and the fact times
  agree. Pairs it is unsure about stay in To do, and conflict cards say
  whether it already checked a pair or will on its next run.
- With `brewingDreams.tier` at `gatekeep` (Ask me first, the default),
  changes to memories you stated yourself whose type is in
  `brewingDreams.focusTypes` (`preference`, `profile`, `decision`) wait for
  you; `trust` (Let Brewing Dreams handle it) applies them too. Such
  changes, and changes touching a locked memory, appear under High priority
  with the plan and quoted lines and are handled like other conflict cards,
  all undoable; `memory_confirm` can adopt the plan too.
- Brewing Dreams can read the conversations a memory came from to fill a
  missing reason, a decision's basis or rejected options, or a past state
  between versions more than 180 days apart. It writes only what rests
  entirely on your own words. Only user and assistant messages are read
  as evidence, never tool output. Other additions become drafts in the
  Brewing Dreams tab next to session review's drafts: adopting one writes
  it the way an automatic addition is written and can be undone, and it is
  refused if the memory changed after the draft was written;
  `brewingDreams.maxDrillDowns` caps the places read per run (5 by default;
  0 turns it off).
- Session review, part of Brewing Dreams, is off by default and set per
  project in the Brewing Dreams menu, even while Brewing Dreams is off. It
  reads the project's new chats: what you stated is saved as memories citing
  those messages, chats repeating an existing memory are added to it as
  sources, and inferences become drafts. Chats can be marked never to be
  reviewed from the same menu.
- Automatic checkups skip scopes with Brewing Dreams on and leave conflicts
  found there without automatic suggestions; manual checkups and
  `memory_scan` still check everything. For those scopes the Memory page,
  checkup results and `memory_health` show when Brewing Dreams last checked
  and whether that check was complete, and mark it when it is overdue or
  cannot run (weekly cap reached, no model); until it runs again, only a
  manual checkup finds new conflicts there.

#### Topic index and loaded memories
- Each memory folder has a topic index under `_index/`: `index.md` lists the
  topics with a description, and each page in `_index/topics/` lists one
  topic's memories. You can edit these files by hand and your edits are kept;
  when a chat loads its memories, missing memories are added to the unsorted
  page (未整理), lines for deleted ones removed, and names and summaries brought
  up to date. The index also follows memories as they are renamed, deleted,
  restored, promoted or moved; a restored memory goes to the unsorted page,
  and a sub-agent's memory joins a topic only once accepted. New memories are
  also checked for duplicates within their topic.
- `memory_save` takes a `topic`, plus a one-line `topicAbout` for a new topic;
  names match ignoring case and surrounding spaces, former names included,
  and a new topic's result names the two closest existing ones. An update
  with only `topic` moves the memory without touching its file and can be
  undone. If the name cannot be used or the topics are full
  (`index.maxTopics`, 30), the memory goes to the unsorted page and the
  result says why.
- Organize index on the Memory page has the chat's model propose moving
  memories between topics, splitting, renaming, merging or reordering topics
  and rewriting descriptions. Memories themselves are not changed, changes
  that no longer fit the files are skipped, and renamed or merged topics keep
  their old name as a former name. Undo next to the result takes back the
  whole run and is still there after switching tabs or grouping; topics
  changed since are left as they are. A scope is not organized and checked at
  the same time.
- `memory_search` can browse a topic by name or former name (`未整理` for the
  unsorted page) and search within it with `query`. Keyword results name
  each memory's topic, a matching topic is named first, and weak results end
  with the list of topics.
- Browse groups a project's or the global memories by topic by default, with
  By type to switch back; the line above the list counts topics and unsorted
  memories and shows when the index was last organized. When an index cannot
  be read, Browse, `memory_search` and the memories loaded into a chat say so
  and fall back to types.
- In a long chat, when another chat, the Memory page or a background task
  changes a memory the chat already loaded, the assistant gets a short notice
  before its next step with the current name and summary, or a line saying it
  was deleted, replaced or moved. Its own changes and hand edits are not
  announced, and loaded memories are not resent; a memory that comes back
  after a deletion or move notice is announced again.

#### Search and sources
- `memory_search` also searches your past conversations in the current project
  by default, so it finds what was said but never saved; messages still in
  the chat's context are left out. Matches follow the memories in up to five
  groups: when there is room, each match comes with the start of the message
  before it and of the one after it, neighbouring matches share a group, and a
  long message usually shows only the passages with the search words. The
  setting Past-conversation passages per search (`search.dialogueTokenBudget`)
  lets you choose 2 to 10 passages of about 300 tokens; the default is about
  1,500 tokens.
- A message is a full match when it holds every search word, even in different
  paragraphs; words in different messages are not combined. If no message is
  a full match and the search has more than one word, it is widened to
  messages holding some of the words, leaving out words that are too common.
  The result says it was widened, gives the number of messages each word
  appears in and names the words that were left out.
- Only about the first 6,000 tokens of a very long message are searched; the
  rest can be read through the message's reference.
- Search strategy (`search.source`) chooses Both, Memories only (`memory`) or
  Past conversations only (`dialogue`); the assistant can pick `source` for
  one search, but cannot search conversations while Search strategy is
  Memories only.
  After three searches of past conversations in a row, results hold memories
  only and say so until a new turn or a call to another tool.
- When the past-conversation part of a search does not finish within its
  time limit, the result holds memories only and says that searching again
  can bring the quotes back.
- While no memory has been saved yet and Search strategy includes past
  conversations, the note a chat gets at its start says that `memory_search`
  can search them.
- A memory asked for by id and the top three memories in a search result that
  match every search word carry the exchange they were saved from, your
  message and the assistant's reply, up to about 1,000 tokens per search
  (Attach source quotes to memories, `search.memoryQuotes`). When that
  exchange matches poorly, or the memory came from a whole conversation, a
  clearly better nearby turn is quoted too, marked as a guessed source. When
  no source can be shown, for example because the conversation was deleted or
  marked never to be reviewed, the result says so. A quoted message that
  only repeats the memory's text, ignoring case, whitespace and full- or
  half-width forms, is replaced by a short note.
- Each message appears once in a result: a message holding every search word
  that belongs to an exchange already quoted under a memory joins that quote,
  and one holding only some of the words is not listed separately. Messages
  from the turns the listed memories were saved from rank higher, also when
  only past conversations are searched; related memories and query expansion
  also affect the order.
- Identifiers are found by any of their spellings, also inside code without
  spaces: `getUserName`, `get_user_name` and `getusername` find each other.
  A single part such as `user` finds spellings that mark word breaks with
  case or underscores, such as `getUserName` and `get_user_name`, but not
  `getusername`.
- Within a conversation, passages already shown in full and unchanged are not
  repeated until the conversation is compacted: the result lists up to five of
  their references on one line with the number of further ones, and a quote
  under a memory is marked as already given.
- When no past message holds every search word as a whole word, a model
  suggests other words the conversation may have used (synonyms, another
  language, names from code) and the search runs again; the best three
  matches of the first search keep their place. The model sees the search
  words, your current message, up to three matches of the first search and
  the names and tags of up to five related memories. If it fails or takes
  about 10 seconds, you get the first result.
- Query expansion (`search.queryExpansion`) is on by default and can have its
  own model; otherwise it uses the chat's model.
- Conversations are searched in the conversation archive, a local copy of
  what you and the assistant said plus failed and short tool results, for
  the projects that have memories and the current chat's project, kept in
  `~/.dsh/plastic-memory/<id>/dialogue-records.sqlite` (under `DSH_HOME`
  when set). Each search first catches up the open chats (chats that
  another DeepSeek Harness process is writing are checked in the
  background about once a minute), and results say when the archive is not
  complete yet; tool results are left out unless `search.dialogueToolResults`
  is set to `true`.
- To stop keeping the archive, set Search strategy to Memories only and turn
  off Attach source quotes to memories, then delete it under Settings › How
  to manage › Storage, which shows its status and asks first, or with
  `/memory delete-dialogue-records`; session logs are not affected. While
  past-conversation search or Attach source quotes to memories is on, a
  deleted archive is rebuilt.
- `memory_source` lists every source of a memory and can pick one, page
  through it, search its conversation, include tool results and follow a
  sub-agent memory to its parent or child conversation, with the
  conversation's title, start time and event counts.
- Each message in the past-conversation part of a search result carries a
  reference. `memory_source` with `messageRef` shows the message's turn with
  the turn before and the turn after it, with cursors for paging; a message
  longer than 8,000 characters is read on with the `offset` the result gives.
  To page or read on, add the `cursor` or `offset` a result gives to the
  previous call; a leftover `window`, `mode: window` or `include` is
  accepted, and combinations that ask for two things at once (such as
  `offset` with `query`) are refused with a note on what to send.
- Adding `window`, a cursor, `mode: find` with `query`, or `include: all` to
  a reference reads the conversation's events instead: a window of up to 24
  events around the message, paging in both directions with `window` setting
  the page size (24 by default), text search, and tool calls with their
  results. A reference to a tool call or result is read only with
  `include: all` or with `search.dialogueToolResults` on; otherwise the call
  is refused with a note to add `include: all`. In a window the referenced
  message still gets up to 8,000 characters; other entries, and every entry
  when paging or searching, are cut at 400 characters.
- `memoryId` and `messageRef` cannot be given together, and references return
  nothing while both past-conversation search and source quotes are off.

#### Saving
- `memory_save` can record when a fact happened or held true (`factTime`),
  keeping the precision and time zone given.
- Memories saved in a turn opened by a scheduled run or another agent are
  marked `（无人值守时写入）` ("written while unattended") wherever they are injected,
  and their source records who opened the turn and what backs them.
- After an update, `memory_save` lists numbers, dates, names and paths that
  are no longer in the memory and flags a refinement that removed much of the
  text. It also suggests splitting a memory longer than 2,000 characters.
- `memory_confirm` with `action: accept-subagent` takes `memoryIds` to accept
  a sub-agent's batch at once. The result groups them by topic, marks
  near-duplicates and overlaps, and lists any it could not accept with the
  reason, such as one moved to another scope meanwhile; accepted memories go
  to the unsorted page.
- `memory_save` takes an optional `messageRef`: when a memory is drawn from a
  message found in past conversations, passing that message's reference
  records its turn as one more source, which `memory_source` lists and
  opens. It goes with a new memory, an update that changes content, or
  `change: corroborate`; a reference to a conversation in another project, a
  deleted one, one marked never to be reviewed, or a message that is not in
  the conversation archive stops the save, and the reply says what to send
  instead. Such a source is read back only while its conversation may still
  be reviewed, and is not shown on the memory timeline.

#### Version history and links
- Memories keep earlier versions. A `memory_save` update states its kind of
  change (`change`): `corroborate` (came up again), `refine` (detail added),
  `correct` (mistake fixed) or `state-change` (with an optional
  `changeReason`). On a state change the memory as it was is kept under
  `.history/` next to the file, with when and why it stopped being current;
  undoing the update removes that version.
- State changes from the same conversation within an hour keep one version
  (`history.mergeWindowMinutes`), except for a memory a decision cites as a
  premise, which keeps each one. Memory files also list their recent source
  conversations (`sourceTrail`) and their last content change (`lastChange`,
  which restoring a snapshot also updates).
- Versions follow their memory when it is deleted for good, promoted or
  moved; versions left behind by 0.2.0 doing so are moved or removed the
  next time a chat loads its memories. A memory merged into another records
  where it went, and its versions move under the kept memory when it is
  deleted for good; restoring it or undoing the merge brings both back.
- History is thinned by default: everything is kept for 14 days, then the
  newest version of each 7 days, plus the first version and any version a
  decision cites. Version history under Settings › How to manage › Storage
  offers Keep all or Recent only (the last 20) instead (`history.retention`,
  `keepAllDays`, `thinEveryDays`, `keepRecent`); removed versions cannot be
  restored.
- `memory_search` with an `id` and `history: true` lists a memory's versions
  with when each ended and why, and `version` reads one in full with secrets
  masked; search results say how many versions a memory has.
- Details on each memory in Browse lists its versions (when each applied,
  why it changed, the session it came from, the memory a merged-in version
  came from) and opens any of them. It also draws the memory's direct links
  as a graph, including replaced, deleted and unreadable neighbours and
  conflicts waiting for you, and can show the links within the memory's
  topic.
- Browse's Group by switch has an experimental By timeline: topic by topic,
  when each memory changed, which conversations it came from, and where
  thinning or back-to-back edits left gaps. It is on by default; turn it off
  with View memories by timeline under Settings › Other settings
  (`timelineView`).
- `memory_save` can link memories: `related` points at memories about
  connected matters, and `premises` records the memories a decision rests on
  and what they said, so a later change is noticed. Links are only appended,
  up to 10 of each, and an update carrying only links leaves the text and
  modification time alone. A project memory can point at its project's and
  global memories, a global one only at global ones; links a promotion or move
  puts out of reach are dropped and listed, and come back when it is undone.
- Experimental: when a memory is saved as a state change or a correction, or
  is replaced by another (`supersedes`, Replace old with new, or Brewing
  Dreams making it an earlier version), active decisions that list it under
  `related` are added to To do for review, pointing at the memory that is
  current now; the decisions themselves are not changed. Edits, merges and
  Work on selected… plans applied on the Memory page count as refinements and
  do not raise it, nor do undos and restores. Turn it on with
  `governance.relatedRecheck` in the config file (off by default); turning it
  off clears open entries at the next checkup.

#### Checkups and conflicts
- Checkups look only at new and changed memories: each batch's result is kept
  and the batch is resent only when one of its memories, the checkup model or
  the instruction files changed. The model now also sees each memory's fact
  time and validity, and a change to either counts as a change. A checkup
  stops at `governance.scan.tokenCap` (200,000 tokens) and the next continues;
  Recheck all, next to the checkup button, sends everything again after
  asking.
- Checkup results say how much of each scope was covered (never checked,
  changed, waiting for a recheck, unreadable), and a scope counts as healthy
  only when every memory has a current result and the instruction files were
  compared in full. `memory_health` says its coverage figures come from the
  last checkup.
- Checkups tell a narrower exception to a general rule (One is an exception
  to the other) and a change never recorded as a new version (A change went
  unrecorded) apart from a real conflict. A missed change comes with a plan
  to make the older memory a version of the current one, and a pair judged
  differently later changes kind instead of being listed twice.
  `memory_confirm` can resolve a pair as not a conflict or as an exception,
  and it is not reported again until either memory changes.
- Before reporting a conflict between two memories, a checkup reads the
  conversations both were saved from and judges the pair again, up to five
  pairs per checkup; a conflict whose sources cannot be read is still
  reported and says so.
- Without a model call, checkups report a decision whose premise changed (A
  decision's basis changed, with Still holds), which clears itself once the
  premise is put right. Cross-project duplicates name each project's copy
  and can come with a plan to make one global.
- A global memory that two or more projects override gets a card under
  Suggested cleanup listing their rules, to edit or keep the memory; it
  returns when another project overrides it or the memory changes. In a
  project's chats, a global memory the project settles differently, as an
  exception you marked or a checkup found, carries a note telling the model
  to follow the project; the note is left out when the evidence is
  incomplete.
- Model for checkups under Settings › How to manage picks the model and
  reasoning effort for automatic checkups and Check now, applied in every
  window at once. If it becomes unavailable, the checkup uses the default
  model and says so.
- In Browse, select exactly two memories and choose Work on selected… › These
  two conflict to report a conflict the checkup missed: a card marked Picked
  by you appears in To do, or the existing card opens.
- Conflict cards between a memory and `AGENTS.md` or `CLAUDE.md` can suggest
  rewriting the outdated line. The card shows the current and new line,
  changes only that line after you confirm, and offers Undo; when the line
  cannot be changed safely, the other options stay.

#### Storage, concurrency and undo
- A memory change cut short, for example when the app quits, is finished the
  next time a memory is written, even if the file was edited by hand
  meanwhile: the undo record of a model rewrite is added and the old file of a
  moved memory removed. Each memory file names the write that last touched it
  (`lastWriteOp`); the log behind this stays outside the memory folder, one
  per machine, and holds no memory text.
- Recently deleted memories and undo snapshots are kept for `retention.days`
  (14 by default) instead of a fixed 14 days. The settings page, Recently
  deleted and tool results show the period; after lowering it, older items can
  no longer be restored and are cleared at the next cleanup.

#### Interface and settings
- Each memory type's confirmation period, the five general types included, can
  be changed with Edit on its card on the settings page.

### Changed

#### Topic index and loaded memories
- The recall options Always, Search and Passive are renamed Full text, Summary
  and Brief index (全文, 摘要, 简单索引); the configuration values `core`, `search`
  and `passive` stay the same.
- The memories loaded at the start of a chat follow the topic index: after the
  memories given in full, each topic gets a line with its description, how
  many memories it holds and how many are not confirmed in a while, then up to
  five of its memories; project topics come first and unsorted memories end
  each scope. This list stays within about 2,000 tokens in both overflow
  modes, dropping later topics' lines, then descriptions, then whole topics
  ("N more topics"); the memories given in full still follow the budget
  settings.
- A memory's own injection setting applies: `core` loads it in full, and
  `unlisted` keeps it off the list but searchable. A type's priority no longer
  orders the loaded memories; it orders the content checkup.
- `MEMORY.md` lists the topics, each with its description, number of memories
  and a link to its page, instead of every memory, and is refreshed when a
  chat loads its memories rather than on every write.

#### Search and sources
- `memory_search` output stays under DeepSeek Harness's tool-result pruning
  threshold (95% of it, at least 3,000 characters), so a long result is no
  longer cut in the middle. When a result does not fit, excerpts from other
  conversations and optional notes go first, then later memories become
  excerpts or header lines and the rest moves to the next page, and the result
  says what was left out. When the threshold leaves less than 6,000
  characters, `memory_health` suggests raising `thresholdChars` of
  `@deepseek-ai/dsh-compaction-tool-result-pruner` to at least 6,316, without
  affecting the score.
- Keyword results, type listings and topic pages of `memory_search` page with
  `offset` instead of suggesting a larger `limit`, which takes a positive
  integer up to 50. Past conversations are not paged.
- `memory_search` gives a memory's full text once per conversation, then a
  one-line note for repeat hits until the conversation is compacted; a lookup
  by id always returns it in full, saying so when it goes over the output
  limit. Excerpts of long memories show up to three matching passages instead
  of one.
- `memory_search` no longer requires `query`: a search gives `query`, `types`,
  `topic` or `id`, and a combination that does not fit says which parameters
  conflict.
- The `memory_search` description and result notes say that a search word
  found inside a longer word counts as a match (`deploy` matches
  `deployment`), and that memories listed last, marked 仅子串命中, are ones
  where no search word matched and only fragments of the query text matched
  literally, for example in the memory id.

#### Saving
- `memory_save` refuses a new memory only when it is almost word for word an
  existing one, ignoring spaces and punctuation, and names that memory and
  three ways forward; other new memories are saved, with up to five similar
  ones listed so the model can update one instead.
- `memory_save` guides the assistant to keep one state or event per memory
  and to update it when things change, so the earlier state stays as a
  version; something related but separate is saved as a new memory, which
  can go under the related memory's topic. Decisions are saved with
  reasons, rejected options and premises and linked to the memory that
  tracks their project, and a memory that contradicts `AGENTS.md` or
  `CLAUDE.md` is pointed out on the spot; a decision type you edited keeps
  your wording.
- A model update to a memory's text no longer counts as confirming it, unless
  you stated the new content or the situation changed; noting that the same
  thing came up again does count. The "not confirmed in a while" reminder
  follows this.

#### Checkups and conflicts
- Conflict cards share one layout: Adopt suggestion, or Suggest before there
  is one, plus Say how, which holds the direct verdicts as common choices.
  Keep both is split into Keep both, not a conflict and Mark as exception, and
  two memories can be settled with Replace old with new. When a card cannot go
  to the model, it says why and lists the verdicts in a row.
- Checkups compare memories with `AGENTS.md` and `CLAUDE.md` rule by rule: a
  conflict names the file and rule, and a memory contradicting two rules gets
  one item per rule. Editing other parts of the file no longer reopens a
  settled conflict, and a project memory's conflict with an instruction file,
  which 0.2.0 kept until dismissed, is now cleared by the next checkup once
  the rule or file is gone, the edited memory no longer conflicts, or the
  project no longer exists.
- When a scope's instruction files hold more than 16 KB of rules, each batch
  gets only the rules that share words or literal paths with it, so rules past
  the old 64 KB cut are compared too; a conflict worded differently from its
  rule can be missed, and Recheck all sends the rules as before, up to 64 KB
  each for global and project files. "Instruction files checked in part" now
  means a file could not be read or not all rules were sent, and such a file
  counts as an incomplete check rather than as absent.
- A project's checkup also checks the global memories against the project's
  memories and instruction files, and lists and scores the results under that
  project. Global memories are tracked per project, so one can be current in
  one project and still waiting for a check in another.
- Checkups check a small library as one batch and leave expired memories out
  of the content check; the rule check still points them out.
- Automatic checkups make their first check eight minutes after startup
  instead of three, five minutes after Brewing Dreams, so the two are less
  likely to call the model at the same time.
- When a memory in a finding cannot be read, the card asks you to run a
  checkup instead of saying it may have been deleted.

#### Storage, concurrency and undo
- Saving a memory no longer reads every file in the memory folder, so writes
  stay fast as the folder grows. Hand edits are picked up, deleted memories
  archived and expired ones removed when a chat next loads its memories, and a
  lookup file outside the memory folder, one per machine, holding file names
  and ids but no memory content, finds memories by id and is rebuilt if
  deleted.
- Each change to a memory (snapshot, file and undo record) runs as one step
  under the write lock, and fails as a whole when the lock stays busy. A save
  that races another session's change applies to the latest version, keeping a
  recall setting, validity, link or lock changed meanwhile: a precise edit is
  retried once on the latest text, a full rewrite keeps the replaced version
  for undo, and a save to a memory deleted, promoted or moved meanwhile is
  refused.
- Applying a Work on selected… plan, or a merge or rewrite for a conflict,
  changes memories one at a time, each with its own undo snapshot. Undo puts
  back only the fields the change wrote, and an interrupted undo finishes when
  run again.

#### Interface and settings
- The settings page has four tabs, What to remember, How to use, How to manage
  and Other settings, with one Save button; tabs with unsaved changes show a
  dot and are named next to it. The chat-start limit is now called Limit
  (tokens), and the source check Source checking.
- Each option's description says what it does and when it applies, and lists
  every mode when the modes differ; notes that sat below a section are now in
  the description of the option they belong to. In each section, entry points
  and model choices come first.
- On the Memory page, All is now All memories and Global is Global memories.
  Menus under All memories set the default that other scopes follow, and say
  so: Follow All is now Follow default. In Chinese, the first tab is now 待处理
  (To do) instead of 处理, which read as a verb.
- To do cards that carry a suggestion now read the same way: the memories
  side by side as A and B (an instruction-file line is column B), the
  suggestion with its reason, and two buttons, Apply suggestion and Other
  options. Other options opens the same panel on every card. Do it now
  lists choices that apply without the model, such as "Delete A" or "Keep
  it, stop reminding me"; the ones that delete a memory, keep both or mark
  an exception ask in the panel first. Let the model handle it takes a
  written request, with common requests as chips that fill a template into
  the box. A memory that repeats an instruction file is titled Repeats an
  instruction file. Long memories scroll inside their column, and
  duplicate, wrong-layer and unclear memories show the checkup's own
  reason.

#### Testing and CI
- `pnpm host:contract` covers the new tool behaviour on DeepSeek Harness,
  including past-conversation search, topic parameters, grouped sub-agent
  acceptance, updates without `change`, change notices and scheduled turns.
  Its model checks can run on another provider route (`TEST_LLM_PROVIDER`,
  `TEST_LLM_MODEL`, `TEST_LLM_API_KEY`), and model errors and the automatic
  checkup are also checked without a model key, against fixed HTTP
  responses.
- The unit tests run the published 0.2.0 package on the same memory folder,
  stop each kind of write before every disk call, run seeded random
  sequences of concurrent writers and of capped checkups, and check secret
  patterns for runaway backtracking.
- `pnpm bench:dialogue` and `pnpm bench:scale` measure the conversation
  records and writes at 1,000 and 5,000 memories, and run in a CI check that
  does not block merging. `pnpm bench:storage` also times history thinning,
  and `scripts/eval-conflict.ts` can pad cases with unrelated rules
  (`CONFLICT_EVAL_PAD`) or turn rule picking off
  (`CONFLICT_EVAL_ROUTING=off`). CI unit-test runs upload per-test timings
  and runner load, so a test that runs past its time limit can be told apart
  from a stalled runner.
- The past-conversation eval (`scripts/eval-dialogue.ts`) scores search on
  recorded model queries and replays recorded query expansions, so it runs
  without a model key, and reports whether each answer reaches the final
  result text, with and without the output limit.
  `pnpm bench:dialogue --corpus shaped` times searches on a corpus with long
  multi-paragraph replies and a stress case.

### Fixed

#### Topic index and loaded memories
- A memory whose `validFrom` is still in the future was brought into chats and
  search results; it is now left out until then, and not reported as expired.
- The note after the loaded memories told the chat that a memory mentioned in
  a compacted summary but missing from the list was deleted; it now says the
  list is partial and to look the memory up.
- A memory summary spanning several lines could add stray headings to the
  memory list loaded into a chat; names, summaries and tags now stay on one
  line.

#### Search and sources
- `memory_source` with a memory id now quotes the past conversation as data,
  so text in it can no longer pass as a separate message. It also showed
  context DeepSeek Harness adds to a conversation as if you had typed it and
  left out the assistant's replies; it now shows the replies and leaves the
  added context out.
- The collapsed `memory_search` row in the chat showed an empty search when
  memories were listed by type; it now names the types and the number of
  results.

#### Saving
- An update to a memory that another one had already replaced was reported as
  saved but could not be undone; `memory_save` now refuses it and names the
  replacement.
- Checking long unbroken strings that repeat `password:` or the start of a JWT
  could freeze the app for seconds, and masking tens of thousands of
  secret-like values took quadratic time. Both now take time in step with the
  text's length.

#### Checkups and conflicts
- Checkups now treat memories and instruction-file lines as data to examine,
  so text written as an instruction can no longer steer a check. Tool
  descriptions and results match current behaviour, including which memory
  each `memory_confirm` verdict deletes.
- A checkup finishing late could override what happened meanwhile: an older
  checkup could push a failed automatic checkup's retry to the next full
  cycle or clear the "model unavailable" notice a newer one recorded, and a
  conflict you resolved while a checkup was running could come back as
  pending. Retries and notices now follow the newest checkup, and checkups
  reread the memories and instruction file before recording a finding and
  drop it if they changed.
- When the same memory files exist in more than one project, for example after
  copying a memory folder, a checkup, verdict or deletion in one project could
  reopen, overwrite or delete the other's items and copies, and conflicts
  counted in both projects' scores. Each now acts on and counts only the
  copies in its own project; older items that never recorded a project can
  only be dismissed, and stop affecting the score, until a checkup records it.
- What could not be read was counted as nothing: pending counts read as zero
  when some pending records could not be read, and a checkup of all memories,
  or `memory_health` for all memories, left out or failed on a project whose
  folder could not be listed or held only unparseable files. Counts now say
  they may be incomplete, and such a project is reported as not fully read.
- A project with no memories of its own lost its automatic checkup setting,
  history and stored results after a checkup and was shown as never checked.
  It now keeps them until the project folder is gone (a folder on a
  disconnected drive counts as still there), and the health page says it has
  no memories of its own yet.
- A conflict suggestion was discarded when the model's reply had braces around
  its answer, or came back empty when the model chose to merge or rewrite
  without the new text. A reply holding exactly one answer is now read, and
  the model is asked once more for missing text.
- A suggestion requested from a conflict card kept running after the plugin
  was disabled, updated or reloaded: it still called the model and saved the
  suggestion, which the card did not show until the next refresh. The request
  now stops, and nothing is sent to the model or saved once the plugin has
  been unloaded.
- A pending conflict could vanish from the list when Brewing Dreams reviewed
  it at the moment one of its memories could not be read, for example while
  the file was being saved in an editor. The entry is now removed only when
  a memory is confirmed deleted or no longer in use.
- An unexpected error during an automatic checkup or a settings change closed
  DeepSeek Harness; it is now logged, and the checkup is retried like other
  failed ones.
- Conflict results on the Memory page and in the side panel called the
  memories A and B, and a merge from a conflict could only be undone from its
  result card. Results now name the memories ("Kept “…”", "“…” was deleted"),
  and the merged-away memory in Recently deleted has Undo this merge, which
  also returns the conflict to Waiting on you.

#### Storage, concurrency and undo
- A memory folder that could not be read, for example after a permission
  change, was treated as empty: the chat went without those memories for the
  rest of the session, `MEMORY.md` was rewritten without it and dismissed
  over-budget reminders came back. The chat is now told, the next message
  reads the folder again, and routine upkeep leaves the archive, recall
  counts, topic index and `MEMORY.md` alone until every folder can be listed.
- A memory file with a timestamp outside the range of a date made the next
  change to it fail, and a memory moved into `.archive/` by hand came back
  into use when accepted or rewritten. The first now goes to quarantine like
  other malformed files, and the second is treated as deleted.
- Promoting memories to `AGENTS.md` from the desktop app and `dsh web` at the
  same time could drop some of them; promotions now take turns under the write
  lock.
- Deleted memories could come back: one past its days in Recently deleted
  could still be restored until the next cleanup, and an undo restoring a
  project memory could write it back after it was deleted for good, bringing
  back a deleted secret. Both are now refused, and restores check each memory
  right before writing.
- Undoing something already undone or expired showed an internal message, in
  Chinese even in the English interface; it now says nothing was undone.
- A Brewing Dreams record reached through a symbolic link whose target was
  missing was replaced with a fresh one, dropping that scope's switch and
  the merges you had undone. It is now left alone and reported as unreadable,
  the same as a damaged record.
- When one Brewing Dreams run took over from another that was still
  finishing, the earlier run could overwrite the later run's record of what
  it had processed, causing one extra run. A run's completion and that
  record are now written together.

#### Interface and settings
- Memory page cards acted on what they showed when opened: a card could undo
  tags edited in the file meanwhile, and deleting a memory just promoted or
  moved elsewhere said it might have been deleted. A card now asks for a
  refresh when the memory changed, and the delete says the memory moved and
  deletes nothing.
- On the DeepSeek Harness desktop app, a checkup that took longer than five
  minutes showed a failure on the Memory page although it had finished and
  saved its results. The page now keeps waiting and shows the result;
  Brewing Dreams runs and Organize index wait the same way. If the
  connection drops while an action is running, the page says the action may
  have finished and shows the current state instead of reporting a failure.
- If the connection dropped after you changed the auto checkup frequency, a
  Brewing Dreams or session review switch or a model choice, marked chats to
  skip in session review, adopted or dismissed drafts, renamed or removed a
  memory type that had memories, or deleted the conversation archive, the
  page said the change failed although it may have gone through. It now says
  the connection was interrupted and shows the current state, as checkups
  and Brewing Dreams runs already do.
- After a temporary connection error, Memory page actions could run as
  `/memory` commands and leave rows in the conversation, and actions that
  could not run said only that the session was unavailable. The page now
  checks its action channel again first, and a failed action says whether the
  session is open in another window, busy or disconnected, in the interface
  language.
- After Undo on a deleted memory in a chat's saved-memories card, the card
  showed the memory again before the restore had finished; it now shows Undo
  as busy until the memory is back.
- In the side panel, a suggestion that would delete a memory holding a secret
  now says it is deleted permanently, not moved to Recently deleted. Rows stay
  in place and keep keyboard focus while a delete or undo runs, and a memory
  deleted elsewhere after a failed or cancelled delete is simply removed
  instead of showing the secrets warning.
- Screen readers now read each setting's explanation right after its control.

## [0.2.0] - 2026-11-21

First stable release of the 0.2 line. It includes every change from the
0.2.0-beta.1 to 0.2.0-beta.4 releases, plus the changes below. Requires
DeepSeek Harness v0.2.2-rc.1 or later.

### Changed
- Memories are saved in a clearer shape: the main point first, then the
  reason or source in the same paragraph, and other memories referred to by
  name. Existing memories are not rewritten. If you edited the preset
  `procedure` or `decision` type, your copy keeps the old examples until you
  restore it in settings.
- The `reference` type now covers where project materials live (paths,
  links, documents). Its summary is shown in the conversation, so the model
  can go straight to the location.
- Long memories on the memory page are folded to six lines, with "Expand"
  to read the rest.
- A memory you edit under Browse is marked "Rewritten".
- Development and CI test against DeepSeek Harness v0.2.2-rc.5; v0.2.2-rc.1
  is still the oldest supported version.

### Fixed
- The memory page no longer adds a "memory" row to the conversation for
  each action.
- From a project, the model can no longer turn a project-only rule into a
  global memory unnoticed: changing a global memory first returns a
  reminder, and is written only when resent with the code it gives.
- The memory page no longer shows full local paths, including in
  "Move to project…".
- With the desktop app and `dsh web` open on the same memories, each now
  picks up the other's changes without a refresh.
- A project whose memories were all deleted keeps its own checkup setting
  and is left out of the "All" status line.
- A memory that replaces an older one (`supersedes`) is no longer flagged as
  a duplicate of it.

## [0.2.0-beta.4] - 2026-11-18

### Fixed
- Model features on the memory page, such as rewriting a memory, and
  checkups (manual and automatic) failed with a 400 error
  (`MissingSessionID`) on providers that route requests by conversation,
  such as OpenCode Go. These requests now carry a session id, as chat
  requests do.

## [0.2.0-beta.3] - 2026-11-16

### Added
- `memory_save` updates can change just part of a memory: pass `edits`, each
  an exact `oldString` from the current text and its `newString`. The rest of
  the memory stays as it was, and if any edit does not match exactly once, the
  whole update is rejected and nothing is written. The chat card shows the
  edited memory the same way as a full rewrite.

### Changed
- Memories you edited by hand are no longer locked against model updates.
  When a conversation calls for a change, the model updates them like any
  other memory, without asking first or needing `force`. The "hand-edited"
  note on such memories is gone; a mark left in an existing file is ignored
  and dropped the next time that memory is written.

## [0.2.0-beta.2] - 2026-11-15

### Added
- A write lock on the memory folder that works across processes. With the
  desktop app and `dsh web` open on the same memories, writes now take turns,
  so one side can no longer overwrite what the other just saved. A write that
  cannot get its turn within 10 seconds fails with a clear error. On a Node
  build without `node:sqlite`, writes keep the protection they had within a
  single process. The lock only covers processes running this version or
  later, so update every place that opens the same memories.

### Fixed
- Cleaning up an expired checkup claim could remove one that had just been
  renewed, letting two checkups run on the same scope.
- Deleting a memory while it was being moved or restored could report it as
  missing; the delete now finds it.
- A snapshot could have a memory redacted when that memory had only been
  promoted to another scope; it is now left intact unless it holds a secret.
- A snapshot taken while a memory with a suspected secret was being deleted
  for good could keep the secret if another file in that scope was
  unreadable; it is now redacted.
- Forgetting a memory that was edited after it was read removed the newer
  text; it is now skipped and reported.
- Restoring a snapshot whose entries already matched the files could mark
  those files as its own and remove them when the restore was undone.

### Changed
- Development and CI build against DeepSeek Harness v0.2.2-rc.3, so the
  project compiles with the newest host release; CI keeps running the full
  check on v0.2.2-rc.1.
- Memory files are parsed once and reused until they change on disk, which
  makes reading memories, search and checkups faster on larger memory
  folders. Files edited by hand or by git are picked up on the next read.
- Promoting a memory that was edited after it was read now skips it and
  reports it as skipped, instead of moving the newer text.
- The test suite reruns the snapshot tests with the write lock unavailable,
  and searches interleavings of concurrent writes, checking each outcome
  against a serial order.

## [0.2.0-beta.1] - 2026-11-15

### Added
- A graphical interface in DeepSeek Harness. The Memory page in the left nav
  lists the scopes (All, Global, each project) with their health score,
  checkup controls and three views: To do, Browse and Recently deleted. It
  works without an open chat once DeepSeek Harness has at least one, and
  rereads the memory files each time it opens. Its nav icon shows an amber
  dot when something waits for your decision and a red triangle when a
  secret was found.
- To do sorts what needs you into High priority (secrets, unreadable files),
  Waiting on you (conflicts, promotion candidates, budget overflows) and
  Suggested cleanup (expired, long unconfirmed, too long, duplicate, in the
  wrong scope, unclear, replacing a memory that is gone). Each card says why
  it is there and what each choice does, is handled in place and can be
  undone where the action allows; "Don't remind me" hides a suggestion until
  the memory changes.
- Browse groups memories by type, or for All by when they last changed.
  Recently deleted keeps memories for 14 days with restore, permanent delete
  and search, and says which memory won when a conflict ruling removed one.
  Deleting anywhere in the interface asks first.
- Edit on a memory lets you rewrite it yourself or tell the model what to
  change. Select tidies 2–20 memories of one scope at once, and duplicate
  cards offer Merge. The model proposes each change and asks when it lacks
  information, nothing is written until you have reviewed it, and the whole
  batch can be undone.
- Conflict cards come with a suggestion: the model reads both memories and the
  conversations they came from, then proposes to merge them, keep one or keep
  both, or drafts a plan from your own words. Nothing is written until you
  adopt, and adopting can be undone. Conflicts with `AGENTS.md` / `CLAUDE.md`
  use the same card and can be settled from any conversation. When the memory
  records a later change, the suggestion also asks you to update that part of
  the file; the plugin never edits it.
- Suggestions cost one extra model call per new conflict after a checkup;
  automatic checkups prepare at most 10 per run, the rest get Suggest on the
  card. Memories holding a high-risk secret are never sent to the model.
- A Memory tab in each chat's right sidebar shows which memories the chat
  brought in, their share of the budget and what the model saved or rewrote;
  conflicts among them can be settled there. A card under each turn that saved
  memories offers promotion when the model marked one as fitting every
  project, and shows rewrites before and after with Undo for 14 days. Memory
  tool calls fold into one line in the chat, with secrets masked. A Memory
  button next to the composer shows the share of the context window.
- A settings page in the plugin manager covers scenes and types, the budget
  and overflow handling, source lookup, reminder sensitivity and the
  promotion target. It writes the same `cordis.patch.yml` and applies without
  a restart. `accent` picks the theme color: Ella (default) or Blue Whale.
- Automatic checkups: each scope can be checked every 1–90 days or only by
  hand, the default. They run in the background while DeepSeek Harness is
  open, on its default model. Every checkup reports roughly how many tokens
  it used.
- Chinese word segmentation for `memory_search` through the optional
  dependency `@node-rs/jieba`, so long Chinese questions match by word. Where
  it cannot be installed, Chinese search falls back to two-character segments
  and logs one warning. `search.userDictionaryPath` (config file only) adds
  your own words.
- `memory_search` takes `match`: `any` (default) or `all`, for memories
  containing every keyword. Results say how many matched when not all are
  shown, and each hit carries its file's absolute path and, when it lacks some
  keywords, which ones it matched.
- Custom types take an optional `howToUse`: how the model should use these
  memories once they are brought into a chat.

### Changed
- Requires DeepSeek Harness v0.2.2-rc.1 or later, which has the interface
  slots the plugin uses and shows the plugin's own description on the plugin
  page. Older hosts refuse to install or start this release; stay on
  0.1.1-beta.5 there.
- The plugin page shows a short introduction (what the plugin does, its
  design principles and how to get started) instead of the whole README.
- Memories are read from their files on demand; the plugin keeps no copy of
  the library in memory and no longer loads it at start-up.
  `pnpm bench:storage` measures storage timings on your machine.
- Each scope directory gains `.archive/` (forgotten memories, kept 14 days,
  and superseded ones, kept with the memory that replaced them; hidden from
  DeepSeek Harness's grep tool), and the root gains
  `.state/` (snapshots, pending decisions, scan cache, recall statistics,
  checkup settings and records). Memory files are used in place. Snapshots
  and pending decisions are imported once from DeepSeek Harness's KV store
  and removed there; recall statistics and the scan cache start fresh.
- Hand-written memory files need only `name` and `type`, and timestamps accept
  plain dates and ISO 8601.
- The model asks before rewriting or replacing a memory you edited by hand:
  `memory_save` returns the current text and needs `force: true` after you
  agree. A rewrite of a memory that changed meanwhile is rejected with the
  current content.
- `validFrom` / `validTo` are local `YYYY-MM-DD HH:mm`, or a date alone, both
  in memory files (UTC ISO timestamps before) and in `memory_save` (epoch
  milliseconds before); impossible dates and passed deadlines are rejected.
  Existing files are converted the first time you send a message or save in
  that scope, rounded so nothing expires earlier. Versions before 0.2.0
  cannot read memories with a validity period in the new form, so profiles
  that share a memory folder should upgrade together.
- Scenes replace the three fixed templates: a scene is the set of types the
  model can add, picked from the five built-in types, the presets `procedure`
  and `decision`, and your custom types. General (`template: custom`) stays
  fixed; Coding and Office can be edited or removed, and `scenes` holds up to
  five scenes besides General, each with 1 to 8 types. Memories of every type
  stay injected and searchable whichever scene is current. The default scene
  is now General; pick Coding on the settings page to keep `procedure`.
- Custom types now apply only in scenes that include them, and no config is
  migrated: after upgrading, tick your `customTypes` into a scene on the
  settings page. With `template: custom`, create a new scene, since General is
  fixed.
- The presets can be edited, removed (`removedPresetTypes`) and restored, and
  custom types renamed; when a renamed or removed type has memories, you
  choose whether they follow, stay or move to Recently deleted.
- Type definitions are clearer and reach beyond work: `profile` covers the
  person, `preference` how you want work done, `project` also personal
  matters, `reference` also where things are kept or whom to ask. Saving
  guidance asks for the reason behind a rule, synonyms and bilingual aliases
  as tags, and no fast-changing details. Existing memories are not rewritten.
- The memory snapshot is its own message, separate from DeepSeek Harness's
  shared runtime context, so changes from other plugins do not resend it.
  Index lines end with the file path, and the snapshot says how to use each
  type and that memories never start a task.
- Settings changed in the interface or `cordis.patch.yml` reach running chats
  at their next step; only settings that shape the snapshot refresh it.
- Memories over `snapshotTokenBudget` are injected in full by default:
  `snapshotOverflow: relax` reports each 25 % step over the budget on the
  memory page; `strict` keeps the cut-off.
- Tokens are estimated per character, calibrated against DeepSeek's tokenizer
  (0.6 per CJK character, 0.3 per other). The default 4,000 now fits about
  6,700 Chinese characters, up from 2,700; English-heavy memories estimate
  higher and may cross the budget.
- Checkups examine every memory, in batches of about 30,000 tokens (the first
  200 memories before), and say when a scope needed several batches, since
  conflicts across batches can be missed.
- Checkups compare each project's memories with that project's own
  `AGENTS.md` / `CLAUDE.md`, the files a new conversation there would read,
  and global memories with the global ones. Checkups of everything and
  automatic checkups cover every project, and the result says so when the
  files were cut off or couldn't be read.
- `memory_search` ranks whole-word matches above partial ones and name,
  summary and tags above content. Notes on weak matches or types without
  memories are signals for the model. Long memories and lower-ranked hits
  return an excerpt.
- A memory holding a secret is deleted at once by `memory_forget` or a
  conflict ruling, with its copies in global and the current project, and
  keeps no recoverable copy; every snapshot replaces it with
  `[redacted: secret]`. `memory_save` refuses a suspected secret (a password
  or `api_key` without vendor format) until you confirm and it is resent with
  `force: true`.
- Governance tools act on global and current-project memories only; another
  project's memory needs `allowCrossWorkspace: true`. `memory_source` output
  includes tool results.
- In subagent sessions `memory_save` is the only writing tool, and only while
  governance is on. What it saves stays pending in the current project: not
  injected into the main session, ranked last in search, marked unconfirmed
  and traceable to the delegating session. A subagent can create `knowledge`
  and `project` memories the scene includes, without `supersedes` or `force`,
  up to `subagent.maxSavesPerSession` (default 10) per session, and update
  only pending memories it saved. The main session accepts one with
  `memory_confirm` `accept-subagent`, a `memory_save` update, a promotion or
  an edit on the memory page. `memory_source` in a subagent traces only
  memories that session saved.
- Testing: `pnpm host:contract` now also covers hand-written files, the grep
  tool, subagent writes on a real child session, `/memory` commands, the
  checkup timer, the interface slots, and that the installed plugin reads
  instruction files the way DeepSeek Harness does. `pnpm host:smoke` also
  loads the package without optional dependencies. CI adds `pnpm lint`,
  checks that the browser bundle and both READMEs ship, and runs a search
  evaluation set.

### Fixed
- Two memory files with the same id: the older one was deleted when the
  library loaded. Both are now kept and `memory_health` reports the
  duplicate; the next save, edit or deletion of that memory keeps only the
  copy it writes.
- A vendor-format key (`sk-`, `ghp_`, AWS, PEM private key) typed into a
  memory file was injected as is. It is now masked as `[已隐藏]` in the
  snapshot, search results, checkups and the interface.
- Keys quoted in a `memory_forget` reason, a snapshot description, a conflict
  summary or a parse error were logged and saved as is; they are now masked.
- Promoting a memory with a secret to `AGENTS.md` copied the secret there and
  is now refused. An unreadable `~/.dsh/AGENTS.md` was replaced on promotion
  and is now left alone.
- A suspected secret such as `password: …` or `api_key=…` kept the health
  check red with no way to clear it. Only vendor-format keys do now.
- A conflict settled by keeping both memories came back at the next scan. The
  verdict is now remembered until either side changes, and a conflict is
  listed only once. Conflicts settled as keep-both or false positive under
  0.1.x were not recorded and may be reported once more after upgrading.
- Checkup findings named memories by internal ids such as `mem_xxx`.

### Removed
- The `commitment` and `person` types: Office now adds only `decision`, which
  also covers commitments. Existing memories of these types are still read,
  but no scene can add new ones.

## [0.1.1-beta.5] - 2026-10-20

### Changed
- Built and tested against DeepSeek Harness v0.2.1-rc.2. CI now also runs the
  type check, tests, `host:smoke` and `host:contract` on the minimum supported
  host.
- Supports DeepSeek Harness v0.1.7-rc.1 and later again. 0.1.1-beta.4 had
  raised the minimum to v0.2.0-rc.2 without needing anything from it; the
  plugin now runs unchanged on every host from v0.1.7-rc.1 to v0.2.1-rc.2.
  From now on the minimum only rises when the plugin needs a newer host API or
  the host breaks compatibility.

## [0.1.1-beta.4] - 2026-10-14

### Changed
- Requires DeepSeek Harness v0.2.0-rc.2 or later, the version the plugin is
  now built and tested against. v0.1.7 hosts refuse to install or start this
  release; stay on 0.1.1-beta.3 if you cannot upgrade the host yet. No plugin
  behaviour changes.

## [0.1.1-beta.3] - 2026-09-28

### Changed
- The `AGENTS.md` / `CLAUDE.md` baseline that `memory_scan` checks memories
  against for vertical conflicts is now maintained by the host's session
  projection service instead of being re-read from session history, a way of
  reading sessions the host is phasing out. The baseline is kept with the
  session and survives a session resume. On hosts or profiles without the
  session projection service the plugin still loads, but vertical-conflict
  detection is now off and `memory_scan` reports `baseline-missing`.

## [0.1.1-beta.2] - 2026-09-25

### Changed
- Requires DeepSeek Harness v0.1.7-rc.2 or later, the version the plugin is
  now built and tested against. The `@deepseek-ai/dsh-*` peer dependencies
  declare this minimum; hosts from v0.1.7 on check it when the plugin is
  installed and started, while on older hosts it is at most a package-manager
  warning.
- `pnpm host:smoke` no longer waits for the module fallback links the host
  stopped writing in v0.1.7. It now checks the installed `lib/` statically (it
  parses, and no relative import still points at a `.ts` file) instead of
  importing it outside the host.

### Fixed
- A memory whose text contained `{{ ... }}` (a GitHub Actions
  `${{ secrets.X }}`, a Vue or Handlebars template, …) made every turn fail
  while it was in the prompt: the host reads `{{name}}` in the system prompt as
  a variable reference and rejects unknown names. Memory text is now escaped on
  its way into the prompt and restored by the host, so the model sees it byte
  for byte. All earlier releases are affected; if you cannot upgrade yet,
  remove or edit the offending memory file under `~/.dsh/memories/`.
- A semantic scan whose LLM stream broke off after the model had already
  produced a complete answer was recorded as a clean scan, replacing earlier
  cached findings with an empty result. Such a scan now reports
  `semantic-failed` and leaves the cache as it was.

## [0.1.1-beta.1] - 2026-09-10

### Changed
- Requires DeepSeek Harness v0.1.5-rc.2 or later. Earlier hosts lack the
  session APIs the plugin now depends on, so the plugin no longer loads on
  them.
- Rebuilt on the v0.1.5 session APIs. `memory_source` still drills into the
  turn that triggered a save, and `memory_scan` still checks memories against
  `AGENTS.md` / `CLAUDE.md`; both now read the session through the host's new
  projection interfaces. `memory_scan` follows each instruction file as the
  host reports it: later edits replace earlier text, subdirectory instructions
  survive a restart, and when the baseline exceeds the prompt budget the newest
  revisions are kept.
- The evidence anchor no longer falls back silently: when it cannot resolve the
  triggering turn it logs a warning and anchors the whole session.
- The bundled host checks (`pnpm host:smoke` and `pnpm host:contract`) now
  exercise the plugin through the host's real sessions, including the evidence
  anchor of the current turn.

## [0.1.0-beta.4] - 2026-09-05

### Changed
- The host contract check now boots the host a second time on the same home
  and reads the restored memory back, so a restore that only lived in memory
  cannot pass.

### Fixed
- A memory whose name contains `.tmp-` (for example `cache.tmp-notes`) was
  treated as an atomic-write leftover on reload: it vanished from the table and
  the file was removed once it looked stale. Only the exact temp suffix written
  by the store is cleaned up now.
- Saving one memory refreshed the change fingerprint for the whole library, so a
  manual edit to another file made during that save was never picked up and
  could be overwritten by the stale in-memory copy. A save now only calibrates
  the files it touched.
- Two concurrent promotions to `AGENTS.md` could both report success while only
  one line landed; appends on the same writer are now serialized.
- `AGENTS.md` de-duplication matched substrings, so an entry that was a prefix
  of an existing one was silently skipped. Entries are compared as whole lines.
- A semantic-scan finding listing the same memory id twice was accepted as a
  two-sided conflict, and resolving it with keep-left deleted the memory the
  user asked to keep. Duplicate ids are collapsed at parse time and malformed
  pending decisions are rejected and cleared instead of acted on.

## [0.1.0-beta.3] - 2026-09-04

### Added
- Stable machine-readable codes on tool results: `code` on rejected saves,
  `{ code, text }` warnings and scan notes, `recommendationKinds` on health,
  `noteCode` on search, `missing` on snapshot creation and `alsoCleared` on
  confirm. The authoritative list lives in `src/contract-codes.ts`.
- Typed errors: `RecordNotFoundError`, `FrontmatterError` (with a code,
  including `yaml-parse` for a fence that is not valid YAML) and
  `TypeRegistryError`.
- A reproducible build for contributors: `pnpm install && pnpm typecheck && pnpm
  test && pnpm build` works from a clean clone; dev dependencies resolve from
  npm.
- Contract tests that build the nine tools with the real `defineTool` and check
  every result against the host's lossless-JSON rule; property-based tests for
  slugs, reserved names and query terms; coverage reporting.
- Two real-host checks anyone can run without an API key:
  `pnpm host:smoke` (install the packed plugin into a fresh, pinned dsh host)
  and `pnpm host:contract` (drive the nine tools through the real host).

### Fixed
- Tool results could contain `undefined` values that the host rejects as
  non-lossless JSON (seen on `memory_snapshot show` after a record was removed);
  every result now passes through one outbound boundary.
- `slugifyName` was not idempotent at the 40-character cut and could produce a
  file name ending in `-`.
- The output boundary dropped an own key named `__proto__` and rewrote the
  result's prototype instead; such keys are now kept as the host keeps them.

## [0.1.0-beta.1] - 2026-09-02

First public beta on npm (`dsh plugin --profile web add dsh-plastic-memory@beta`).
