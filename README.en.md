<div align="center">

![Plastic Memories](assets/banner.jpg)

*"I'm scared. Sometimes I even think it would have been better to have none of these memories from the start. If memories didn't keep piling up, and I were just something that ran on its program, how much easier that would be." — Isla, Plastic Memories*

# dsh-plastic-memory

**Plastic Memories · a long-term memory plugin for DeepSeek Harness**

[简体中文](README.md) · **English**

![Version](https://img.shields.io/badge/version-0.2.5-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Platform](https://img.shields.io/badge/platform-DeepSeek%20Harness%20v0.2.2--rc.1%20%E2%80%93%20v0.4.1--alpha.1-4D6BFF)

[Installation](#installation) · [Getting started](#getting-started) · [Guides](#guides) · [Feedback](#feedback)

</div>

A long-term memory plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that automatically saves and maintains the information that matters from your everyday conversations, and can search both the memories it distills and the original text of past conversations. What to remember, how to search, how memories are maintained and more can be configured and combined to suit your needs.

## Recently added

- **Search past conversations**: memory files hold distilled information, while excerpts from past conversations keep fuller context, and in most cases the two work best together. In this release the memory search tool can also find excerpts from past conversations. By default it searches both, and you can turn on just one: memories only suits general, long-lived, reusable information and uses less context; past conversations only suits complex, fast-changing situations where the agent needs to search and reason on its own.
- **Semantic search** (optional, off by default): beyond keywords, vector search finds memories and past conversations that mean something similar and ranks them together with keyword matches. Connect a cloud or locally deployed (Ollama) embedding model through an OpenAI-compatible endpoint.
- **Brewing Dreams** (experimental): tidies memories on its own in the background while idle. You can turn it on for all memories, for global memories only, or for a single project. It is an experimental feature that you turn on yourself, and it will change substantially as we improve it.
- **Organized by topic**: when the model saves a memory, it files it under a topic on its own; Brewing Dreams later reorganizes the topics, and you can also trigger this by hand on the Memory page. In a new chat, memories that are not loaded in full are listed by topic in an index.
- **Links, premises and version history**: memories can link to each other. A decision also records which memories it is based on and what they said at the time; if a premise changes later, a checkup reminds you to revisit the decision. When the situation a memory describes changes, the model updates that memory and keeps the earlier state as a past version, noting when it stopped applying and why. A memory's Details on the Memory page show its link graph and every past version.
- **Lighter, finer checkups**: memories that were already checked and have not changed keep their last result, so a new checkup only looks at new and changed memories. Memory conflicts are now split into contradictions, exceptions and missed changes.
- **More flexible settings**: the settings page now has four tabs: What to remember, How to use, How to manage and Other settings. New options fall into four groups:
  - **Model choice**: checkups and Brewing Dreams can each use their own model and reasoning effort.
  - **Search strategy**: search memory files only, past conversations only, or both.
  - **Brewing Dreams policy**: before changing an important memory, it asks for your approval first by default, or you can have it make the change directly, and you can restore the run if you don't like the result; you can also choose which memory types count as important. It can run on all memories, global memories only, or a single project.
  - **Version history**: past versions are kept indefinitely by default. You can also turn on automatic cleanup to keep only the last 14 days of versions; versions a decision is based on are always kept.

<table align="center">
  <tr>
    <td align="center" width="50%"><img src="assets/screenshots/settings-search.png" alt="Search strategy in settings" width="100%"><br>Search: memories only, past conversations only, or both</td>
    <td align="center" width="50%"><img src="assets/screenshots/dreams.png" alt="The Brewing Dreams view on the Memory page" width="100%"><br>Brewing Dreams: keeps your memories organized</td>
  </tr>
</table>

Upgrading from 0.2.0? Read the [upgrade notes](#installation) first. For the full list of changes, see the [changelog](https://github.com/KKL08/dsh-plastic-memory/blob/main/CHANGELOG.md).

## What it does

- **Saves on its own**  
As you chat, the model captures your habits and preferences, lessons learned, project context and workflows, each marked as something you said explicitly or something the model observed or inferred. Every memory is a Markdown file stored per project; when one fits every project, the plugin suggests promoting it to a global memory.
- **Recalls when needed**  
A new chat starts with the core memories and an index grouped by topic already loaded. During a chat, the model searches for relevant memories as needed (alongside your past conversations by default), and the top results include the exchange each memory came from. When necessary it goes back to the conversation a memory came from.
- **Ongoing upkeep**  
**Checkups** look for duplicates, contradictions, outdated and overly long memories within a project, and between project memories, global memories and `AGENTS.md`, then give a health score and suggestions for you to act on. Run one manually or schedule automatic checkups. **Brewing Dreams** (experimental, off by default) tidies memories in the background while no chat is running. It first checks new and changed memories, then makes the changes it is confident about: filing memories into topics, merging duplicates and settling contradictions between old and new memories that the source chats back up. When needed, it goes back to the original chats to fill in details. Turn it on from the Memory page for all memories, or only for global memories or a single project. By default, changes to important memories wait for your approval. If you don't like a run, you can restore everything to how it was before the run.
- **Always visible**  
When a chat adds or updates memories, a card appears under the reply so you can deal with them on the spot. The whale-tail icon below the input box shows memory usage and counts; the right sidebar shows the memories brought in at the start of this chat and the ones written along the way. When a checkup or Brewing Dreams needs a decision from you, Memory in the top-left sidebar shows a reminder dot. The Brewing Dreams tab lists every run, with each change it made.
- **Your own setup**  
General, Coding and Office scenes are built in, and you can define your own scenes and memory types, choosing what gets remembered and how. On the settings page you can also set how each type is brought into a chat, whether search covers past conversations as well as memories, how much Brewing Dreams may change on its own, and which models run checkups and Brewing Dreams, along with the token limit, source checking and reminder sensitivity.

<table align="center">
  <tr>
    <td align="center" width="50%"><img src="assets/screenshots/chat-card-quiet-open.png" alt="Memory card under a reply" width="100%"><br>Chat card: what was saved or changed this turn</td>
    <td align="center" width="50%"><img src="assets/screenshots/sidebar-memory.png" alt="Memory tab in the right sidebar" width="100%"><br>Right sidebar: memories brought into this chat</td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="assets/screenshots/memory-page.png" alt="To do view on the Memory page" width="100%"><br>Memory page: checkup findings listed under To do</td>
    <td align="center" width="50%"><img src="assets/screenshots/settings-scenes.png" alt="Scenes and memory types on the settings page" width="100%"><br>Settings: scenes and memory types</td>
  </tr>
</table>

## Design principles

- **Recording matters; upkeep matters more**  
Saving and searching are only part of long-term memory. Over time, duplicate, conflicting and outdated memories pile up and start to lead the model astray. Checking memory health, resolving contradictions and letting stale information go are just as much part of the job.
- **You make the key calls**  
The model proposes how to maintain and improve your memories, and by default important changes wait until you confirm; with Brewing Dreams on, the rest of the tidying happens in the background, and you can restore a whole run you don't like. The model proposes and executes; the key decisions stay with you.
- **Every bit of your attention counts**  
Working with an agent comes down to where your attention goes. Most of the time the plugin and the model handle saving, searching and automatic checkups in the background without you. The cards in the chat start collapsed, and together with the right sidebar and Memory in the top-left sidebar they keep memory in view without breaking your flow, ready to expand and drill into whenever you want to look or step in. With Brewing Dreams on, routine tidying such as filing into topics, merging and settling contradictions the source chats back up also happens in the background, and it only checks in when a change is important or it isn't sure. When a checkup finds problems, the items that need your attention are sorted by priority, so your effort goes to the decisions that matter most. As models get more capable, the plugin will take on more of the tidying and interrupt you less often.
- **Plastic memories**  
Everyone works with agents in their own way, and memory shouldn't be a rigid preset template. The base modes work out of the box, and every stage of memory is open to you, from saving and bringing memories in to search and tidying: what gets remembered, how it's used, how much tidying runs in the background and which model does it can all be combined to fit how you work. The plugin is still early; more composable modules are planned to help you build the memory that fits you best.

<table align="center">
  <tr>
    <td align="center" width="50%"><img src="assets/screenshots/memory-status.png" alt="Health score and its breakdown" width="100%"><br>Memory health and To do items</td>
    <td align="center" width="50%"><img src="assets/screenshots/conflict-compare.png" alt="A suggested rewrite next to the originals" width="100%"><br>The model suggests improvements; you make the call</td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="assets/screenshots/chat-card-quiet.png" alt="Memory card collapsed to one line" width="100%"><br>Cards stay collapsed so your flow isn't interrupted; expand when needed</td>
    <td align="center" width="50%"><img src="assets/screenshots/settings-type-dialog.png" alt="A memory type of your own" width="100%"><br>Create your own memory types</td>
  </tr>
</table>

## Architecture

<table>
  <tr>
    <td><img src="assets/architecture.en.svg" alt="Architecture overview" width="1000"></td>
  </tr>
  <tr>
    <td align="center">Architecture overview</td>
  </tr>
</table>

## Installation

Supports DeepSeek Harness v0.2.2-rc.1 through v0.4.1-alpha.1. The plugin is published as the npm package `dsh-plastic-memory`; installing it with the commands below is recommended and quick. Both the desktop app and the web version are supported; the desktop app currently gives the best experience.

**Desktop app (recommended)**: open the Plugins page in the sidebar, click Add plugin, enter the package name `dsh-plastic-memory` and confirm.

**Web version**: add it on the Plugins page as well; pnpm must be installed on your machine.

**Command line**: replace `web` with the profile you want to install into, then restart.

Stable (currently 0.2.5):

```bash
dsh plugin --profile web add dsh-plastic-memory
```

Installation details and upgrade notes

- For a while after a new version is released, DeepSeek Harness may install the previous version first, following pnpm's supply-chain safety policy. To get the new version right away, uninstall the plugin, then install it with the version number, such as `dsh-plastic-memory@0.2.1`.
- To install into the desktop app from the command line (`--profile desktop`): open the desktop app once, quit it completely, run the command, then reopen the app. Other profiles are created automatically if they don't exist. Either the npm-installed `dsh` or the one bundled with the desktop app works.
- Runtime: Node.js `>=24.9.0`. Node.js 22 is no longer supported as of 0.2.1; DeepSeek Harness itself already requires 24.9 or later, so a working install is not affected.
- Upgrading from 0.2.0 or 0.2.1-beta.1: profiles that share a memory folder should upgrade together. After upgrading, reload any open Memory page once: in the web version, reload the browser page; in the desktop app, quit it completely and reopen it. Until you do, the Memory page shows a full-page notice that it needs a refresh.
- Upgrading from 0.2.0 to 0.2.1: profiles that share a memory folder should upgrade together. A profile left on 0.2.0 keeps no earlier version when it edits a memory, clears Recently deleted and undo snapshots on its own schedule, ignoring the retention setting, and its chats stay out of reach of Brewing Dreams. The first checkup after upgrading rechecks every memory once and uses more tokens than usual. The conversation archive is built in the background; until it is ready, searching past conversations covers only the chats already added. The first time memories are loaded, a topic index is built and existing memories start under Unsorted, then move into topics as memories are saved, the index is organized or Brewing Dreams runs; `MEMORY.md` becomes an overview generated by topic.
- Upgrading from 0.1.x: your memories are kept. To also keep pending items and past snapshots from 0.1.x, install 0.2.2 and open DeepSeek Harness once before upgrading to the latest version (0.2.2 supports DeepSeek Harness 0.2.2-rc.1 and later versions prior to 0.4.0). Profiles that share a memory folder should upgrade together, since older versions cannot read upgraded memories that have a validity period. For pending conflicts migrated through 0.2.2, run a checkup again: the same pair is reported again and can then be handled as usual. The migrated entries can only be dismissed for now.
- DeepSeek Harness is still in pre-release and may ship breaking changes. Before upgrading DeepSeek Harness, check the supported versions in this document and the changelog.

## Getting started

1. **Chat as usual** and the plugin notes what is worth remembering. Each time it saves something, a small card appears under the reply: open it to see what was saved, delete it right there, or jump to the Memory page to edit it further.
2. **Start a new chat** and click the whale-tail icon below the input box to see how many memories this chat brought in and wrote. Open the Memory tab in the right sidebar to see exactly which memories were injected and which were written along the way.
3. **Open Memory in the top-left sidebar** to browse global memories and every project's memories in one place. You can search, edit and delete them, and recover deleted ones within the retention period (14 days by default, adjustable in the config).
4. **Try a checkup**: click Check now or set up Auto checkup. Issues that need your attention are collected under To do with carefully analyzed suggestions, and the final call is yours.

## Guides

The guides are currently available in Chinese only.

| Guide | Contents |
| --- | --- |
| [Plugin architecture](https://github.com/KKL08/dsh-plastic-memory/blob/main/guide/how-it-works.md) | How the plugin is built: how it writes, injects, searches and tidies memories, and the tools the model can call |
| [Using the interface](https://github.com/KKL08/dsh-plastic-memory/blob/main/guide/interface.md) | The Memory page, right sidebar, chat cards and settings page, and what each can do |
| [Memory types and scenes](https://github.com/KKL08/dsh-plastic-memory/blob/main/guide/memory-types.md) | The five base types, scenes, how memories are brought in, custom types, rules for subagent memories |
| [Searching memories and past conversations](https://github.com/KKL08/dsh-plastic-memory/blob/main/guide/search.md) | How a search runs, how results are ranked, what can't be found, and what semantic search adds |
| [Memory file settings](https://github.com/KKL08/dsh-plastic-memory/blob/main/guide/files.md) | Where memories live, what the fields in each file do (validity, locking, links, recall mode), and what to watch for when editing by hand or backing up |
| [Plugin configuration](https://github.com/KKL08/dsh-plastic-memory/blob/main/guide/configuration.md) | Every plugin option in `cordis.patch.yml`, and which settings are adjusted in the interface |

## Feedback

Issues are welcome and help us improve the plugin. Please choose the template that best fits your feedback:

- [Bug report](https://github.com/KKL08/dsh-plastic-memory/issues/new?template=bug_report.yml): something isn't working as expected
- [Feature request](https://github.com/KKL08/dsh-plastic-memory/issues/new?template=feature_request.yml): suggest a new feature or an improvement
- [Other](https://github.com/KKL08/dsh-plastic-memory/issues/new/choose): questions and other feedback

You can also ask your agent to draft it using the [issue templates](https://github.com/KKL08/dsh-plastic-memory/tree/main/.github/ISSUE_TEMPLATE). Remember to check it for private information before submitting.

You can browse existing feedback in [Issues](https://github.com/KKL08/dsh-plastic-memory/issues). At this stage of the project, outside pull requests are not open yet.

## Data and privacy

**Stored on your computer**

- Memories are local files, stored by default in `~/.lightcone/plastic-memory/memories`. When you upgrade from 0.2.2 or earlier, memories in `~/.dsh/memories` are moved there automatically, and the old location becomes a link to the new one.
- To search past conversations, the plugin copies their text into a local SQLite database, `dialogue-records.sqlite`, stored by default in `~/.lightcone/plastic-memory/state/`. If you don't want past conversations searched, or only need to search memories, set Search strategy to Memories only and turn off Attach source quotes to memories on the settings page, then select Delete… under Conversation archive to remove the stored copy.
- The same folder also holds working data such as indexes and checkup results, without the text of your memories.
- Starting with plugin version 0.2.5, Plastic Memory supports `dsh.dataDirs`, a community-maintained third-party protocol, so backup plugins that support it can back up memories stored in the default folder. Memories may contain personal information. Read the [requirements and precautions](https://github.com/KKL08/dsh-plastic-memory/blob/main/guide/files.md#备份声明) (in Chinese) before you back them up.

**Sent to models**

The following is sent to the model you set up in DeepSeek Harness:

- **Chats**: memories brought in and past-conversation text returned by search.
- **Checkups and conflict suggestions**: the related memories, instruction files and source conversations.
- **Brewing Dreams**: the memories it tidies and the related conversations.
- **Organizing the index**: the topic list and the names and summaries of memories.

**Semantic search** is off by default. Once it is on, your memories, the text of your conversations and your search queries are sent to the embedding model you set up; with a cloud service, they are sent to the cloud.

**Secret protection**

- Secrets (such as `sk-…`) are not saved when detected; content that looks like a secret is saved only after you confirm.
- Secrets already in your memories are masked when brought into a chat or shown in the interface, and checkups flag them as the highest-priority risk.

## Where the name comes from

The plugin is named after the anime *Plastic Memories*.

In the series, Giftias are androids with human-like feelings and personalities of their own, and their minds have a strict lifespan of **81,920 hours (about 9 years and 4 months)**. Past that limit, without proper care and retrieval, their memory storage falls into severe disorder until they lose their minds and turn into uncontrollable Wanderers.

An agent's long-term memory faces a similar fate: if memories are only ever written and never maintained, outdated, contradictory and redundant ones pile up, crowding the context budget and leading the model astray. So beyond remembering and searching, this plugin gives agent memory **plasticity and a lifecycle**, putting the quality and upkeep of memories first, so that valuable memories stay fresh and stale information is retired cleanly.

| In *Plastic Memories* | In the plugin |
| :--- | :--- |
| **Isla's diary** | Memories captured from everyday chats and kept as local Markdown files, one per memory |
| **Wanderers out of control** | Degraded memories that pile up over time, contradict each other, go stale and lead the model astray |
| **SAI Corp. Terminal Service No. 1** | Regular health checks, cross-checking and cleanup of the memory library |
| **Spotter and Marksman partnership** | The model proposes and executes; key calls such as retiring and cleaning up memories, or promoting them to global, are yours |
| **Revisiting the first meeting** | Memory provenance: when needed, the model goes back to the conversation a memory came from to check it |

## License

[MIT License](LICENSE)

If this project helps you, a ⭐ would be much appreciated.
