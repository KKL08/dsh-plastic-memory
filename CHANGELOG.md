# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [0.2.5] - 2027-01-01

Supports DeepSeek Harness v0.2.2-rc.1 through v0.4.1-alpha.1.

### Added

- Searches can be limited by time and by who said it, so you can ask the agent for things like "only what I said about deployment last week". The time limit applies to memories and past conversations; the speaker limit applies only to past conversations. Conversation quotes attached to memories are not limited by either.
- Memories can now persist in containers such as Docker. When only `~/.dsh` is mounted and the default folder has no memories yet (for example, on a new installation), memories and conversation text are kept in `~/.dsh` and survive when the container is rebuilt. If you are upgrading from 0.2.3 or 0.2.4, move the memories already inside the container by hand: copy `~/.lightcone/plastic-memory/memories` out before rebuilding it, and put it at `~/.dsh/memories` afterwards.
- Plastic Memory now supports `dsh.dataDirs`, a community-maintained third-party protocol, so backup plugins that support it can back up and restore memories stored in the default folder. Memories may contain personal information. If your backup plugin is set to back up all plugin data, your memories may be added to its backups after you upgrade.
- Settings now has **Report a bug** and **Suggest a feature** links that open the GitHub forms. Bug reports are prefilled with the plugin version, the DeepSeek Harness version and the operating system.

### Changed

- Subagents can search past conversations in the current project and look up where a memory came from, in the same way as the main session.
- When you tell a subagent something in its own conversation, the memory it saves takes effect without waiting for the main session, and the subagent can also use what you told it to update or replace other memories in the project. Anything else a subagent saves, including what the main session relays from you, still waits for the main session to accept it.
- Subagents can save memories of every type in the current scene, including custom types, except `profile` and `preference`. They cannot change global memories or memories of those two types, even when you ask them to.
- Memory cards no longer add "accepted by the main session" to memories written by a subagent. Those that took effect directly or were accepted by the main session read "Written by a subagent · level N".
- Memories that subagents saved before the upgrade and that were never accepted stay pending. The main session can accept them, or you can edit them on the Memory page.

### Fixed

- On DeepSeek Harness 0.2.3-alpha.1 and later, past-conversation search now includes the first message you type to a subagent, which was previously left out. Messages sent before the upgrade are not added.
- When you later relaxed a saved rule for only one case, such as skipping approval in test environments, Session review in Brewing Dreams could replace the rule with that exception, and the requirement for all other cases was lost. It now keeps the original rule and adds the exception.
- When a search found matches only in past conversations, the tool call shown in the chat could say that nothing was found. It now says that the match was found in past conversations.

## [0.2.4] - 2026-12-31

Supports DeepSeek Harness v0.2.2-rc.1 through v0.4.1-alpha.1.

### Added

- Brewing Dreams now looks into contradictions and missing details in a session of its own, on DeepSeek Harness 0.4.0-rc.1 and later. It corrects or adds to memories, and creates new ones when session review is on. You can open the session from the Brewing Dreams report to see what it read and what it decided. The latest five sessions stay in the sidebar by default. A new setting, "Finished sessions", changes the number, archives each one as soon as it ends, or keeps them all.
- A new setting under Search strategy, "Search tool output", includes tool errors and shorter tool output in keyword search over past conversations. It is off by default.

### Changed

- Before merging memories, Brewing Dreams checks that numbers, paths and limits such as "must" and "never" are still there. If something is missing it does not merge, and lists the group as a suggestion in its report.
- Under "Ask me first", Brewing Dreams no longer merges important memories and only suggests merging them. Details it wants to add to important memories now wait under To do.
- Past conversations are now searched with the plugin's own keyword index on every supported DeepSeek Harness version, so words anywhere in a long message can be found on versions before 0.4.0 too.
- On DeepSeek Harness versions before 0.4.0, searching part of an error code or function name now finds the full one. Whole-word matches come first.
- The maximum time allowed for semantic search is now 5 seconds (up from 3), and 7 seconds (up from 6) for past-conversation search as a whole. These are upper limits only and do not affect normal use.
- Searching tool output no longer needs `indexToolResults` in DeepSeek Harness.
- When a search cannot cover everything because indexing is still running and nothing matches, the result says so instead of saying that nothing was found.
- The index is built in the background after upgrading; until then, on DeepSeek Harness versions before 0.4.0, older conversations may not show up in search. The conversation archive file does not get smaller by itself. To reclaim the space, delete the conversation archive in the settings, and the plugin collects the conversations again.
- The plugin supports DeepSeek Harness versions before 0.4.2.
- The introduction on the plugin page now describes each recently added feature and links to the forms for reporting a problem and suggesting a feature.
- When Brewing Dreams has reviewed two memories that disagree and changed neither, their card under To do links to the run that explains why. An "A change went unrecorded" card no longer shows the checkup's reason in that case.
- When there is no suggestion on an "A change went unrecorded" card, its main button now reads "Pick the current one" instead of "Apply suggestion".
- For contributors: on DeepSeek Harness 0.4.0-rc.1 and later, `pnpm host:contract` now runs Brewing Dreams from start to finish and checks what was written and what was left for the user to confirm.

### Fixed

- Brewing Dreams now skips an earlier version proposed without a source and goes on filling in the other missing details.
- Brewing Dreams no longer adds the same detail or earlier version to a memory twice after being interrupted and resumed.
- When Brewing Dreams could not read a very long message in full, it could save or change a memory from the part it had read and miss a limit stated at the end. It now asks you to confirm first.
- Keys written after a full-width colon or equals sign (`api_key：…`) are now recognized as suspected secrets. Memories that already contain one can only be deleted permanently.
- An error from the model could show a credential while you were editing memories with it, and log lines sent to DeepSeek Harness could contain one too. Both are now masked.
- A source you had confirmed could be pushed out of a memory's records by repeated weaker ones, which lowered the memory's confidence. The strongest source is now kept.
- On macOS and Linux, other accounts on the same computer could read the memory folder, including past conversations. A newly created `~/.lightcone/plastic-memory` can now only be opened by its owner. A folder that already exists keeps its permissions; to make it private, run `chmod 700 ~/.lightcone/plastic-memory`.
- The first time the plugin starts, it no longer moves `~/.dsh/memories` when the folder only holds another plugin's files.
- The memory list no longer comes up empty when its data grows past 2 MiB.
- One unreadable Brewing Dreams setting stopped automatic checkups everywhere. Now only the projects whose setting cannot be read are skipped.
- Restore records and snapshots written by a newer version of the plugin are no longer restored. You are asked to upgrade instead.
- Pressing Escape now closes the checkup scope menu when focus is on its button, and unsaved changes in it are dropped.

## [0.2.3] - 2026-12-29

Requires DeepSeek Harness v0.2.2-rc.1 or later, and supports v0.4.0-rc.1.

### Added

- Works on DeepSeek Harness 0.4.0-rc.1. Saving and loading memories, the memory views, and scheduled checkups and Brewing Dreams behave the same as on earlier versions.
- Memories now live in `~/.lightcone/plastic-memory/memories`, outside the DeepSeek Harness data folder, so clearing that folder no longer removes them. On the first startup after upgrading, memories in `~/.dsh/memories` are moved there unchanged and the old location becomes a link to the new one, on Windows too. The move is skipped while a conversation is running or a file in the folder is open, and retried at the next startup. Installs with `memoryRoot` set, or with `DSH_HOME` pointing elsewhere, stay where they are.
- `~/.lightcone/plastic-memory/` also holds a record of where the memory folder is, and the plugin adds a few files under `.state/` in the memory folder with its version, the shared settings and the list of workspaces. `PLASTIC_MEMORY_HOME` chooses another folder in place of `~/.lightcone/plastic-memory/`, including for the default memory location. Memories already in `~/.lightcone/plastic-memory/` stay there.
- On DeepSeek Harness 0.4.0-rc.1, a project's memories follow its workspace. Changing a workspace's main folder or removing a folder from it no longer leaves the memories behind under the old path.
- On DeepSeek Harness 0.4.0-rc.1, when a workspace is created on a folder whose earlier workspace was deleted, To do offers the memories that folder had before. Choosing "Switch" brings back those memories and the past messages that go with them; the card can also be dismissed.
- On DeepSeek Harness 0.4.0-rc.1, memories that no workspace uses are marked "unlinked", and their page has a "Link to a workspace" button. The dialog lists workspaces on the same folder, workspaces that used these memories before (marked "Used before"), and workspaces that have no memories yet.
- On DeepSeek Harness 0.4.0-rc.1, projects are shown under their workspace's title. Projects with the same title also show their parent folder.
- On DeepSeek Harness 0.4.0-rc.1, `memory_search` finds past messages through DeepSeek Harness's own session search, so words anywhere in a long message can be found, not only in its opening part. Messages from archived sessions come last.
- A message the DeepSeek Harness session tools already showed in full in the current session is returned as a reference instead of being repeated. On DeepSeek Harness 0.4.0-rc.1, the settings page says when those tools are on.
- When a session is deleted in DeepSeek Harness 0.4.0-rc.1, its text is removed from the conversation archive immediately. Memories saved from it are kept, and looking up their source says that the session no longer exists.
- Searching tool output on DeepSeek Harness 0.4.0-rc.1 needs `indexToolResults` turned on in DeepSeek Harness's `session-search-sqlite` settings, in addition to this plugin's `search.dialogueToolResults`. The search result says so when it is off, and the note beside Search strategy on the settings page names both settings.
- `memory_health` and `memory_scan` accept the project's current folder, or a folder inside it, as the scope.
- If a newer version of the plugin has upgraded the memory folder, this version stops saving, does not load after a restart, and tells you to upgrade, instead of writing in a format it does not know.
- For contributors: CI also runs the full checks against DeepSeek Harness 0.3.0-rc.5, alongside the pinned version and the minimum version.

### Changed

- Semantic search compares the whole of each past message with the query, not only about the first 6,000 tokens. After upgrading, the remaining parts of long messages already in the conversation archive are sent to your embedding model once, in the background. A paid embedding service will charge for this.
- A copy of a project folder kept inside the memory folder (for example `project-old`) now counts as part of that project, so a permanent delete removes the memory from the copy too.
- For contributors: the package check fails when the tarball contains development-only directories, or when the built server code loads a package the manifest does not declare.

### Fixed

- Asking the agent in a project chat to change a global memory could end without anything being saved: the plugin asks it to confirm with a code, but the parameter for that code was not listed for the model. It is listed now, and so is `force`, which is used to save a new memory that was held back as a near-duplicate.
- The conversation archive dropped sessions that DeepSeek Harness left out of its session list while their log still existed (for example a log written by a newer version), so they could no longer be searched. Sessions are now removed only when DeepSeek Harness confirms they are gone.
- When a memory file, a record or a folder cannot be read (a damaged file, a broken link, a sync tool holding the file), the plugin no longer deletes or overwrites data as if it were missing. The step is skipped, and the result or the log says what was left out. This covers permanent delete, restore and undo, checkups, Brewing Dreams, and moving memories between projects.
- Checkups in a project that holds memories of a custom type defined without `decayDays` show an average freshness again. Those memories no longer count as outdated, so the score can shift.

### Removed

- Snapshots and pending items that 0.1.x kept in DeepSeek Harness's own storage are no longer imported. After a direct upgrade from 0.1.x, memories are there but those snapshots and pending items are not; to keep them, install 0.2.2 and open DeepSeek Harness once before upgrading further (0.2.2 supports DeepSeek Harness 0.2.2-rc.1 and later versions prior to 0.4.0).
- Permanent delete does not remove the memory text in old 0.1.x snapshots and pending items that are left in DeepSeek Harness's storage.
- `scripts/export-kv-memories.ts` and the `@deepseek-ai/dsh-storage-domain` peer dependency are gone.

## [0.2.2] - 2026-12-24

Requires DeepSeek Harness v0.2.2-rc.1 or later, and supports v0.3.0-rc.5. The 0.4.0 alpha versions aren't supported yet.

### Added

- The model can now keep going when past-conversation matches don't fit in one result, searching them up to 6 times in a row (up from 3).
- New Vector dimensions setting for semantic search. Use fewer dimensions to save disk space and speed up searches, or leave it blank for the model's default.
- The edit form warns you when you change a number in a memory but its name still shows the old one, and links to the name field.

### Changed

- Max length per search now ranges from 3,000 to 20,000 characters in steps of 500. The default is 7,500, down from 8,000.
- Removed the Past-conversation passages per search setting. Any limit you set earlier still applies until the next time you save the max length. Source quotes attached to memories make up at most about half of a result.
- When the max length is set above 7,500, the plugin also raises DeepSeek Harness's own limit on tool results, so long results from other tools use more context too. If it can't, settings shows the actual limit in effect.
- Searches now allow more time for slow steps: up to 3 seconds for semantic search (up from 1.2) and 6 seconds for past-conversation search (up from 2).
- `memory_save` now has a shorter description and parameter list, and the built-in memory type descriptions have been trimmed (custom descriptions you've changed are kept). `memory_snapshot` loads on demand by default, so the model needs to call `memory_load_tools` before using it.
- Semantic search options such as endpoint and model are now grouped in one row, Endpoint and model, under the switch. Info buttons sit next to each setting's name, and a few unhelpful ones are gone.
- DeepSeek Harness 0.4.0 alpha isn't supported yet. A later release will add support for it.
- More error logs include a stack trace; secrets are still masked.
- A new vector library now uses the embedding model's own dimensions unless you set Vector dimensions. Earlier versions asked for 512. Existing vectors keep their dimensions.
- For contributors: `pnpm test:suggest` lists the tests related to your changes, and `pnpm test:mutants` reports known mistakes the tests miss.
- For contributors: backend tests are now in folders named after the part they check, such as `tests/storage/`, and new test files must end in `.spec.ts`.
- For contributors: `pnpm host:contract` also checks changing settings while DeepSeek Harness runs, disabling and enabling the plugin, and starting with a custom memory folder and memory type.

### Fixed

- Brewing Dreams no longer uses earlier conversations to overwrite a memory you edited or confirmed as still valid.
- Background tasks no longer retry every 5 seconds when vectors can't be saved or the embedding endpoint keeps failing. Settings shows a notice.
- Semantic search settings now say whether a failed request will be retried, and when a search timed out and fell back to keywords.
- Fixed searches returning too little content in some cases when run again in the same conversation.
- Fixed saves being rejected when the model changed only a memory's start or end time, cleared `validFrom`, or left `messageRef` empty.
- Fixed confidence not going up after you confirmed something the model had inferred.
- Fixed some failure messages showing incorrectly in the English interface.
- Fixed the checkup button and overview card saying "Checking…" while the topic index was being organized or a Brewing Dreams restore was running.
- Fixed overdue automatic checkups waiting up to 10 more minutes after Brewing Dreams was turned off.

## [0.2.1] - 2026-12-22

Stable release of 0.2.1. It includes every change from 0.2.1-beta.1 to
0.2.1-beta.4, plus the changes below. Requires DeepSeek Harness
v0.2.2-rc.1 or later; tested with v0.3.0-rc.4.

Upgrading from 0.2.1-beta.4:

- The next checkup looks again at memories that were updated after they
  were first saved. This happens once and uses some extra tokens.
- Upgrade every place that opens the same memory folder together. An
  update card accepted on an earlier beta adds a new memory instead of
  updating the old one.

### Added

- "Confirm in bulk" under Worth a look: tick the memories that haven't
  been confirmed in a while and confirm they're still valid in one step.

### Changed

- With Session review on, Brewing Dreams now updates the original memory
  when a later conversation changes it, and keeps the old text in its
  history. When it isn't sure, or the memory is an important one and "Ask
  me first" is on, the update waits under To do, where you can compare it
  with the current text. After you accept it, you can undo it.
- Brewing Dreams now goes by when you last edited a memory, confirmed it,
  or chose which side of a conflict to keep, so an older conversation no
  longer changes it back.
- One Brewing Dreams run can now change up to 30% of a scope's memories
  (was 20%), or up to 10 if that is more. Duplicates are merged only in
  scopes with 10 or more active memories.
- Undoing a restore of a Brewing Dreams run also removes the conflicts
  the restore had brought back.
- The checkup and Brewing Dreams overview cards now say whether the last
  run finished, what it covered, and how many tokens it used. If it
  didn't finish, they give the reason when it is known, and what happens
  next. "Checked N memories" counts only memories that were there at the
  time.
- If Brewing Dreams can't read its saved model choice, the run is marked
  as failed and the overview asks you to choose the model again.
- You can now change how often auto checkup runs at the top of the Memory
  page, from any tab.
- Settings are easier to scan: controls sit on the right, each
  description is one sentence, and details are behind the info button.
  Semantic search is part of the Search card.
- Project memories come up for confirmation after 30 days instead of 7,
  and Procedure memories no longer need periodic confirmation. Periods
  you have already saved are kept.
- When you ask for something to be remembered in every project, the agent
  is now told that it is saved in the current project first and becomes
  global once you confirm.
- When the agent updates a memory's title or summary together with its
  fact time, it now has to send the new body as well, so the summary and
  the body match.
- The saved-memories card in chat counts each memory once, however many
  times it was changed, and counts only the memories actually replaced.
- Past-conversation passages found by semantic search now list the query
  terms they contain.
- Memory files that start with a byte order mark (BOM), as some Windows
  editors save them, can now be read.
- On Windows, when a memory conflicts with a line in `AGENTS.md` or
  another instruction file, you can now have that line edited for you.
- With the interface in English, the default memory types are described
  in English.
- Testing: `pnpm host:contract` also checks that memories reach the model
  again after a conversation is compacted.

### Fixed

- When Brewing Dreams added a missing reason to a memory, it could also
  put back older text. It now only adds to the current text.
- With Settings open in two windows, changing the semantic search
  endpoint could send the old key to the new endpoint.
- The token estimate for semantic search was too low when some memory
  files couldn't be read. It now says the estimate isn't available.
- After an upgrade, chats started earlier could stop showing which
  memories they loaded, in both the side panel and the button under the
  input box, until you sent another message there.
- On Windows, saving could fail while another program had the file open,
  and moving a memory between a project and global could leave its past
  versions behind.

## [0.2.1-beta.4] - 2026-12-18

Upgrading from 0.2.1-beta.3:

- The first checkup after upgrading checks every active memory again.
  What doesn't fit in one checkup's token limit continues in the next
  ones.
- `search.queryExpansion` is no longer read. You can delete it from the
  config file.
- If you never changed Past-conversation passages per search, each
  search now returns up to about 2,400 tokens of past conversation
  instead of 1,500.

### Added

- The Token limit per checkup (`governance.scan.tokenCap`,
  100,000–1,000,000, default 200,000) can now be changed under How to
  manage › Checkups; it was config-file only. The checkup Overview links
  to it when related pairs are left to compare.
- Optional semantic search, off by default, finds memories and past
  messages that use different words from your query. Set it up under
  How to use › Semantic search: enter an OpenAI-compatible embedding
  endpoint or detect a local Ollama service, test the connection, and
  review what will be sent and the estimated tokens before turning it
  on. Matches found by meaning are labeled and ranked together with
  keyword matches.
- Memories and past messages are sent to the endpoint you set to
  compute embeddings. Turning semantic search off or switching
  endpoints deletes the stored embeddings.
- With semantic search on, checkups, including those in Brewing Dreams,
  also use the saved embeddings to put related memories that share few
  words in the same batch.

### Changed

- In larger libraries, checkups put related memories in the same batch
  and send only what hasn't been checked yet. A checkup counts as done
  once every memory has been checked; related pairs still left to
  compare carry over to the next checkup and are shown in the checkup
  Overview, `memory_scan` and `memory_health`.
- When organizing topics, Brewing Dreams now sends the model only the
  memories that changed since its last completed run, plus any still
  unsorted, so runs on a mostly unchanged library use fewer tokens.
  Organize index on the Memory page still looks at every memory.
- When Brewing Dreams refreshes a memory's summary or tags, the memory's
  update time and last change stay as they were, and the next checkup no
  longer checks it again for that alone.
- Past-conversation search now also returns messages that contain only
  some of your query words, after those that contain all of them, so
  answers spread over several conversations are no longer dropped.
- Each search returns up to about 2,400 tokens of past conversation
  (was 1,500) in up to eight excerpts (was five).
- Development and CI now run against DeepSeek Harness v0.3.0-rc.4.

### Fixed

- Undo this restore in Brewing Dreams now also puts topics back.
  Memories that were in Unsorted before the restore return there,
  topics the restore rebuilt only for them are removed, and topic
  order returns to how it was. Changes you made after the restore
  stay. Before, all three stayed as the restore left them.

### Removed

- Query expansion and its model choice in Settings. It made an extra
  model call when keyword matches were weak; searches now return their
  results without it.

## [0.2.1-beta.3] - 2026-12-16

Upgrading from 0.2.1-beta.2:

- Reload any open Memory page once after upgrading: reload the browser page
  for `dsh web`, or quit the desktop app completely and reopen it. Until then
  the page shows a full-page notice that it needs a refresh.
- Upgrade together every place that opens the same memory folder. An older
  version doesn't see what you marked False alarm, or Not now on an
  unreadable file, so it shows those cards again, and a scope whose only
  secret was a false alarm stays unscored there.
- Past versions are now all kept by default. If you chose Thin out (one
  version a week) or Recent only in Settings, every version is kept from now
  on; to remove old ones, turn on Automatically delete past versions under
  How to manage › Storage (`history.cleanupOldVersions`). `history.retention`,
  `history.thinEveryDays` and `history.keepRecent` no longer have any effect
  and can stay in your config.
- A device still running 0.2.1-beta.1 or beta.2 on the same memory folder
  keeps deleting past versions under its old rule, including versions
  this release writes. Upgrade them together; if one has to stay behind for
  a while, set `history.retention: all` in its config.
- The checkup prompt changed, so the first checkup after upgrading sends
  every active memory to the model again instead of only new and changed
  ones. It uses more tokens than usual, at most `governance.scan.tokenCap`
  per checkup; what doesn't fit is checked by the next ones.
- If you edited the preset `procedure` or `decision` type, even only its
  confirmation period, it keeps the description you saved. To get the new
  description, click Restore default on that type under What to remember,
  then set the confirmation period again if you had changed it.
- Changes Brewing Dreams made on its own can no longer be undone one by
  one; a run is now restored as a whole. Runs from before this release have
  no pre-run snapshot, so they can't be restored. Drafts you adopted can
  still be undone.
- This release is also tested on DeepSeek Harness v0.3.0-rc.2. That version
  needs Node.js 24.22.3 or later in the 24 line, or 26.13.1 or later; the
  plugin's own requirement is unchanged.

### Added

#### Memory page
- A Checkup tab between To do and Brewing Dreams holds what used to sit in
  the page header and the status bar: Check now, with Recheck all in the ⋯
  menu, the last and next checkup and the tokens the last one used, the
  latest result, Decisions for you, the Score breakdown, and Checkup
  settings with Auto checkup.
- An overview under the title shows the health score, how many items wait
  in each To do tier, and how the scope is kept up (Brewing Dreams,
  automatic checkups every N days, or manual checkups) with when it was last
  checked. Under Memories overview it shows the range of scores and the
  default checkup frequency.
- When a scope has items from both checkups and Brewing Dreams, To do has an
  All / Checkup / Brewing Dreams switch with counts, and under All each card
  names its source. The Checkup and Brewing Dreams tabs list their own items
  under Decisions for you, as the same cards.
- A card for a memory wrongly flagged as a secret has False alarm at its top
  right. Once you confirm, the card goes away, the memory no longer keeps its
  scope from being scored, and `memory_health` and `memory_scan` stop warning
  about it, until its text, name, summary or tags change. The flagged part
  stays masked in chats and searches.
- Unreadable-file cards and conflict cards have Not now. An unreadable file's
  card stays hidden until its error changes, and its memories still stay out
  of chats; a conflict stays hidden, with both memories kept, while neither
  changes.

#### Brewing Dreams
- Before a run first changes anything, Brewing Dreams keeps a snapshot of
  the scope's memories, past versions and topic index under
  `.state/dream-snapshots/`. Snapshots follow `retention.days`, at most five
  per scope; `brewingDreams.restoreSnapshots: false` turns them off.
  Permanently deleting a memory also removes it from the snapshots.
- A run that still has its snapshot ends with Restore to before this run
  (Beta). By default, the memories the run changed go back, the ones it
  created move to Recently deleted, and memories saved since then are kept.
  On a project, Full restore puts every memory back to how it was before the
  run. Later runs in the same scope are restored along with it.
- A restore can be taken back with Undo this restore. The memories it
  changed return to how they were before the restore, including any edits
  you made to them since; other memories, and topics you changed after the
  restore, stay as they are. A restore that stops partway can be continued
  or rolled back from the run record, and an interrupted undo can be
  continued. Brewing Dreams, checkups and topic organizing wait until it
  is finished.
- The restore dialog has an optional box for what was wrong with the
  tidy-up. The next Brewing Dreams run follows it. Contradictions the
  restored run resolved come back to To do.

#### Saving, history and search
- `memory_save` has a fifth change kind, `replace`, for when the new
  conclusion is clear but it is unknown whether the old content was ever
  true. The old content is kept as a past version that `memory_search`,
  `memory_source` and the Memory page mark as unverified, and Brewing
  Dreams does not use it as a past fact.
- Each memory keeps a short change trail in its file header (`changeTrail`,
  up to three entries): when its state changed or it was replaced, and why.
  For a state change, the new `previous` parameter adds one sentence quoted
  word for word from the old text, saying what the memory said before. A
  quote that isn't in the old text is left out and the save still goes
  through.
- Search hits and core memories loaded in full mention their latest change:
  the date and, when recorded, what the memory said before and why. The
  model sees what changed without another search.
- Searching with a memory's old wording finds it: when a quote in a change
  trail contains every search term, the memory is listed after the other
  hits and marked as matching an earlier state.
- `memory_search` with `id` and `history: true` pages through every version
  with `offset`; before, it stopped at 50.
- A new switch, Automatically delete past versions (How to manage ›
  Storage, `history.cleanupOldVersions`, off by default), deletes
  versions older than `history.keepAllDays` days (14 by default); deleted
  versions can't be restored. Versions another memory relies on and
  versions merged in from other memories are kept.
- On update, `validTo: ""` clears a memory's expiry, the same way
  `factTime: ""` does.

#### Settings
- The five general memory types (Profile, Preference, Facts & lessons,
  Project, Reference) can now be edited under What to remember › Memory
  types: everything except the display name and identifier, including the
  confirmation period. A changed field shows Restore default beside its
  label, and a changed type shows Edited on its card. General types still
  can't be deleted.
- Only the fields you change are saved, in the new `builtinTypeOverrides`
  config key, so fields you leave alone still pick up improved built-in
  text in later releases.

### Changed

#### Memory page
- The checkup buttons and the Auto checkup menu left the page header, and
  the status bar is gone; both moved to the Checkup tab and the overview. The
  memory count sits to the right of the title, and the Automatic checkups
  link in Settings opens the Checkup tab.
- To do sorts items into three tiers: Critical (secrets), Needs action
  (conflicts, unreadable files, changes Brewing Dreams left for you and the
  other cards that ask for a decision) and Worth a look (suggestions, missed
  changes, exceptions and Brewing Dreams drafts). Each item is its own card,
  and a handled one shrinks to a one-line result, with Undo where possible.
- The cross at a card's top right is where you set an item aside: Not now
  under Needs action, Don't remind me under Worth a look. It replaces Keep in
  each project on cross-project duplicates, Keep in this project on promotion
  suggestions, Keep on cards about projects that set their own rule, and
  Dismiss this finding on changes Brewing Dreams left for you, which no longer
  asks you to confirm.
- The tab count and the list of scopes count Critical and Needs action items.
  The dot on the Memory icon, the Settings status card and the right
  sidebar's "more pending in this project" now count the same items, so an
  unreadable file lights the dot and suggestions no longer count in the
  sidebar. The draft count on the Brewing Dreams tab and the cleanup count
  on To do are gone.
- A project with no memories of its own says so in the overview and on the
  Checkup and Brewing Dreams tabs, and `memory_scan` says there is nothing to
  check there instead of reporting 0 issues.
- The timeline (Group by › By timeline) covers the last 30 days, without the
  Time range switch, and draws each memory as one row under a shared date
  axis: a solid bar for the current version, outlined bars for earlier
  versions and hatched bars for Unverified ones a `replace` left behind,
  with a legend and a line counting how many memories changed and how often.
  Clicking a bar opens the memory's details at that version instead of a
  panel under the row, and Back to list returns to the timeline as you left
  it. Sources, recovered states and Brewing Dreams marks are no longer drawn
  on the timeline; the details list them, along with versions older than 30
  days.
- Past versions in a memory's details start with the current version, and
  each earlier one is labelled Earlier, Unverified or Recovered (a past
  state Brewing Dreams filled in). Opening a version lists its sources: the
  kind of change, the date, the session (by its title when DeepSeek Harness
  provides one) and whether Brewing Dreams added it later; the current
  version shows its sources without opening. Periods with no separate
  version kept appear between the versions.
- The first row of the scope list, All memories, is now Memories overview.

#### Brewing Dreams
- Drafts moved from Drafts for you on the Brewing Dreams tab to To do, under
  Worth a look, each with a line saying where it came from and when. Select
  all appears when that tier shows only drafts, for example with the Brewing
  Dreams filter, and See the drafts waiting for you in a run opens them.
- The Brewing Dreams tab is laid out like the Checkup tab: an overview with
  Run now, the last and next run and this week's usage; Decisions for you;
  the runs; and Brewing Dreams settings with separate Brewing Dreams and
  Session review menus and Choose which chats to read. A scope with Brewing
  Dreams off shows one card with Turn on.
- The per-change Undo in the run record and Undo this run are gone; use
  Restore to before this run instead.

#### Settings
- Limit (tokens), Search strategy, Source checking, Before changing
  important memories and Automatically delete past versions keep a short
  description, and the background opens from an info button at its end. Max
  length per search keeps only its default and range; how DeepSeek
  Harness's tool result pruning threshold caps it is in the configuration
  guide.
- In all memory type forms, read-only boxes keep the normal text color on
  a set-apart background, multi-line boxes grow with their content up to
  about eight lines, and the edit dialog is titled with the type's name.

#### Loaded memories
- The "how to use" lines in the loaded memory snapshot are folded to one
  line each, so line breaks or headings in a type's usage text no longer
  disturb the snapshot.

#### Saving and history
- `memory_save` no longer saves a content update that leaves out `change`.
  Before, the first try was rejected and a retry in the same session was
  saved as a state change, which could keep a mistaken old version as if it
  had once been true; now every such try is rejected with guidance on which
  kind to choose. Link-only and topic-only updates, and edits from the
  Memory page and Brewing Dreams, are unaffected.
- `history.mergeWindowMinutes` defaults to 0 instead of 60, so two quick
  state changes in one chat each keep their own version and the state in
  between is no longer lost.
- A state change that only adds sentences after the old text keeps no
  separate version, since the old text is still in the memory; the save
  result says so. A replace, and a memory a decision relies on, still keep
  one.
- With `governance.relatedRecheck` on, replacing a memory also reminds you
  to recheck the decisions linked to it, as a state change or a correction
  already did.
- New memory ids start with random characters instead of the creation time,
  so memories created around the same time no longer share a long common
  prefix and are harder to mix up when copied. Existing ids keep working.
- When an id passed to `memory_save` or `memory_forget` matches no memory,
  the reply names the closest existing memory if there is one clear match,
  so a mistyped id can be corrected in one retry. If some memories could not
  be read, the reply says so instead of guessing.

#### Tools
- The tool descriptions are shorter, so every request carries less text:
  the `memory_save` description and parameters are about 40% shorter,
  `memory_search` and the seven built-in and preset type descriptions are
  rewritten, and most other tools no longer repeat their parameter texts.
- `memory_scan`, `memory_health` and `memory_promote` are no longer loaded
  at the start of every conversation. When they are needed, the model calls
  `memory_load_tools` and can use them once that call returns, for the rest
  of that conversation; a new or resumed conversation calls it again. The
  Memory page, `/memory`, automatic checkups and Brewing Dreams are
  unaffected. Set `governance.toolLoading: eager` in the config file to load
  all of them up front as before.
- `memory_save` lists `messageRef`, and mentions it in its duplicate
  warning, only while past conversations are searched (Search strategy is
  not Memories only, or Attach source quotes to memories is on), and a
  whole-content update no longer needs `scope`.
- When you name a project memory to promote, the model calls
  `memory_promote` on it directly instead of first asking you to tick it.
  Memories a checkup suggests promoting are still listed for you to tick
  first.

#### Testing and CI
- A change-kind evaluation (`pnpm eval:change-kind`,
  `scripts/eval-change-kind.ts`) runs hand-written samples through
  `memory_save` against a real model and scores which change kind it picks;
  it runs only by hand or from a manually started GitHub Actions workflow.
- Development and CI now run against DeepSeek Harness v0.3.0-rc.2; a
  separate job still runs the same suite on v0.2.2-rc.1, the oldest
  supported version.

### Fixed

- A project that only Brewing Dreams had checked showed no health score. It
  now shows the score from that check.
- The unreadable-file card said Brewing Dreams might pause. Brewing Dreams
  doesn't run for that scope until the file is fixed; the card now says so,
  and only where Brewing Dreams is on.
- A Brewing Dreams draft that fills in a global memory didn't show that
  memory's current text. Its card now does.
- Saving a state change no longer slows down as a memory's history grows.
- Topic lines loaded at the start of a conversation and in `MEMORY.md`
  counted stale memories with the clipped wording 久未确认. They now say
  很久未确认.
- `memory_save` with `supersedes` stored the save even when a listed id
  matched no memory, so the memory it meant to replace stayed in effect next
  to the new one. The whole save is now refused and the reply lists each
  missing id, with the closest existing memory when there is one clear match.
- `memory_save` with `supersedes` recorded every id it was given, including
  memories that were deleted, already replaced by another memory, in another
  scope, or changed during the save. It now records only the memories it
  replaced, and the reply states the outcome for each id. The checkup
  suggestion for a `supersedes` that points at a missing memory now says to
  leave out memories that were restored.
- A Brewing Dreams run that merged memories counted one changed memory for
  the whole merge in the run summary and the overview card. It now counts
  every memory in the merge.
- On DeepSeek Harness v0.3.0, Open file, Open folder and Show in Finder on
  the Memory page and in Settings did nothing. They now work; earlier
  versions of DeepSeek Harness are unaffected.
- On DeepSeek Harness v0.3.0, a to-do reminder, plugin reference, timeline
  priority notice or computer-use notice placed just before your message
  could make the turn count as not started by you, so `memory_save` would
  not record what you said as stated by you. These notices were also
  searchable as if they were chat messages. Both are fixed.

## [0.2.1-beta.2] - 2026-12-12

Upgrading from 0.2.0 or 0.2.1-beta.1:

- Upgrade together every place that opens the same memory folder (the desktop
  app, `dsh web`, other profiles). After upgrading, reload any open Memory
  page once: reload the browser page for `dsh web`, or quit the desktop app
  completely and reopen it. Until then the page shows a full-page notice that
  it needs a refresh. On a page still running 0.2.0, actions that take longer
  than ten seconds, such as Check now, show as failed while they keep running
  in the background; there is no need to click again.
- Coming from 0.2.0, the notes under 0.2.1-beta.1 below also apply: Node.js
  24.9, the first checkups rechecking every active memory, the topic index and
  the tool changes.

Upgrading from 0.1.x: pending conflicts left by 0.1.x can only be dismissed.
Run a checkup again; once it reports the same pair again, the conflict can be
handled as usual.

### Added

#### Brewing Dreams
- Draft cards in Drafts for you have Other options: ask the model to edit a
  draft for a new memory or for filling in an existing one, compare its edit
  with the draft, then adopt the edited text. Adopting can be undone.
- The latest run in the run report says how many things it skipped and why, in
  plain words such as a type the scene doesn't have or a suspected secret.
- When a scope reaches 90% of its topic limit (`index.maxTopics`), a run
  removes topics that hold only a title and former names. Add a line of your
  own to a topic page to keep it.

#### Memory page and tools
- A memory's Details has a Recent actions section listing what you did to it
  within the retention period, such as edits, merges, moves and conflict
  decisions, each with Undo or the reason it can no longer be undone.
- Settings has Max length per search (`search.outputCharBudget`) and the four
  conditions for automatic Brewing Dreams runs: Minimum interval between runs,
  Minimum changed memories, Minimum new messages and Minimum idle time.
- `memory_search` with `topic: "*"` lists every topic with its memory count
  and description, similar memories listed after a save show their topic, and
  Browse grouped By topic shows empty topics as groups of 0.

### Changed

#### Search
- `memory_search` output is capped at the smaller of `search.outputCharBudget`
  (default 8,000 characters, at least 3,000) and a length just under the
  DeepSeek Harness tool result pruning threshold. Output only changes when
  that threshold is 8,423 or more; raise the setting in the config file to get
  the longer output back.

#### Undo
- Undo now stops if a memory it would change was given different links, basis
  or replacements, or was locked, after the change, or if undoing it would
  leave another memory's basis out of date. Changing only the recall level no
  longer blocks an undo, and undoing a Brewing Dreams run leaves its topic
  tidying in place.

### Fixed

#### Brewing Dreams
- Session review often turned preferences you stated yourself, such as always
  answering in Chinese, into drafts. They are now saved as memories; what you
  only agreed to still becomes a draft.
- In scenes without the Decision type, such as the coding scene, session
  review dropped decisions without notice. It no longer asks for that type,
  and anything a run skips shows in its report.
- In projects with many past chats, session review could take many runs to
  reach new messages, because chats with nothing new used up its 10 chats per
  run. Those chats no longer count, and the caps of 8 saved memories and 20
  drafts per run are gone.
- When a run corrected the older of two conflicting memories, the report said
  "Replaced … with …" and counted both. It now says whether the older memory
  was corrected or made an earlier version, and counts only memories that
  changed.
- Undoing one change from a run made its row vanish once the report reloaded.
  Undone changes now stay in the run, marked Undone.
- A run stopped midway showed as Finished once the scope ran again, and one
  stopped by an error only said it didn't finish; both now say why, such as
  rate limiting or an invalid API key. After a credential or network error,
  the second automatic retry waits 24 hours instead of 1 hour.
- Run now while another scope was running showed Running… and could queue the
  same scope twice. It now reads Queued… and names the scope that is running.

#### Memory page, topics and search
- Deleting a memory, even to Recently deleted, removed the Brewing Dreams run
  that had changed it and the undo for its earlier changes. Runs now stay, and
  those undos work again once the memory is restored.
- After DeepSeek Harness restarted, the first visit to the Memory page could
  show "Could not read: session/writer-held: …" or "The data format changed
  and needs a refresh.". The page now retries while showing loading.
- Asking the model about a conflict, for example with Suggest or Ask the
  model, often failed the first time with "could not read the model's reply".
  The first call now usually returns a usable suggestion.
- When two projects, or a project and Global memories, held a memory with the
  same id, a full-library checkup judged both by the newest copy, so a project
  could miss its own conflicts and warnings, and permanently deleting one
  could erase the other's history if its file couldn't be read. Each copy is
  now checked on its own, and the other copy's history is kept.
- Saving with a topic name copied from the topic list or search results could
  create a duplicate topic. Such a name now files the memory into that topic.
- After a Brewing Dreams run sorted every topic, Browse grouped By topic still
  said "Not organized yet". The run now counts as organizing them.
- With tool results included in past-conversation search, replies from the
  memory tools could come back as past conversation, and a message shown only
  in part carried no reference to read the rest. Memory tool replies are no
  longer recorded (earlier ones stay until the conversation archive is
  rebuilt), and partial messages carry their reference.

#### Storage and history
- A memory file or folder behind a broken symbolic link was treated as deleted
  or empty, which could erase its history. It now shows as unreadable and is
  left alone.
- A project folder linked under a different name was missing from the Memory
  page, checkups and Brewing Dreams, and its memories weren't loaded into
  chats. It is now read like any other project.
- Permanently deleting a memory that had been merged into another moved its
  whole history onto the kept one. It no longer does.
- A memory in Recently deleted whose saved versions had all been redacted for
  secrets couldn't be restored. It now restores from its archived file.
- A read-only or unreadable operation log was deleted on the next write. It is
  now left alone.
- With the desktop app and `dsh web` open together, a save could fail because
  cleanup deleted a temporary file the other program was still writing. Such
  files are now kept while that program is running.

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
  upgrading send all active memories to the model again (global memories also
  go along with each project's check), up to `governance.scan.tokenCap` per
  checkup, with the next checkup picking up where the last one stopped.
  Instruction-file conflicts recorded by 0.2.0 do not point at a rule, so
  checkups do not clear them: dismiss them once they no longer apply.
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
  and what they said, so a later edit to one of them is noticed. Links are
  only appended, up to 10 of each, and an update carrying only links leaves
  the text and modification time alone. A project memory can point at its
  project's and global memories, a global one only at global ones; links a
  promotion or move puts out of reach are dropped and listed, and come back
  when it is undone.
- Experimental: when a memory is saved as a state change or a correction, or
  is replaced by another (`supersedes`, Replace old with new, or Brewing
  Dreams making it an earlier version), active decisions that list it under
  `related` (but not under `premises`, which checkups track separately) are
  added to To do for review, pointing at the memory that is current now; the
  decisions themselves are not changed. Edits, merges and Work on selected…
  plans applied on the Memory page count as refinements and do not raise it,
  nor do undos and restores. Turn it on with `governance.relatedRecheck` in
  the config file (off by default); turning it off clears open entries at the
  next checkup.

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
- A pending conflict could disappear when you asked for a suggestion while
  one of its memories could not be read, for example while the file was
  being saved in an editor. The entry is now removed only when a memory is
  confirmed deleted or no longer in use.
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
- If the connection dropped after you changed the auto checkup frequency or
  a model choice, or renamed or removed a memory type that had memories, the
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
