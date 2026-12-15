## New in 0.2.1

- **Brewing Dreams** (experimental): tidies memories on its own in the background while idle. You can turn it on for all memories, for global memories only, or for a single project.
- **Organized by topic**: when the model saves a memory, it files it under a topic on its own; Brewing Dreams, or Organize index on the Memory page, later reorganizes and merges topics. In a new chat, memories that are not loaded in full are listed by topic in an index.
- **Links, premises and version history**: memories can link to each other. A decision also records which memories it is based on and what they said at the time; if a premise changes later, a checkup reminds you to revisit the decision. When the situation a memory describes changes, the model updates that memory and keeps the earlier state as a past version, noting when it stopped applying and why. A memory's Details on the Memory page show its link graph and every past version.
- **Search past conversations**: memory files hold distilled information, while excerpts from past conversations keep fuller context, and in most cases the two work best together. In this release the memory search tool can also find excerpts from past conversations. By default it searches both, and you can turn on just one: memories only suits general, long-lived, reusable information and uses less context; past conversations only suits complex, fast-changing situations where the agent needs to search and reason on its own.
- **Lighter, finer checkups**: memories that were already checked and have not changed keep their last result, so a new checkup only looks at new and changed memories. Comparisons with `AGENTS.md` and `CLAUDE.md` go rule by rule, and memory conflicts are now split into contradictions, exceptions and missed changes.
- **More flexible settings**: the settings page now has four tabs: What to remember, How to use, How to manage and Other settings. New options fall into four groups:
  - **Model choice**: checkups, Brewing Dreams and query expansion can each use their own model and reasoning effort.
  - **Search strategy**: search memory files only, past conversations only, or both.
  - **Brewing Dreams policy**: before changing an important memory, it asks for your approval first by default, or you can have it make the change directly and let you undo it; you can also choose which memory types count as important. It can run on all memories, global memories only, or a single project.
  - **History retention**: every version is kept by default, or turn on automatic cleanup to keep only the last few days of versions (14 by default); versions a decision is based on are always kept.

## More

The full introduction and the notes on upgrading from 0.2.0 are on the [project introduction page](https://github.com/KKL08/dsh-plastic-memory/blob/main/README.en.md). For how each feature works, see the [Guides](https://github.com/KKL08/dsh-plastic-memory/blob/main/README.en.md#guides) in the README; the guides are in Chinese for now.

> **If the plugin helps you, a ⭐ on [GitHub](https://github.com/KKL08/dsh-plastic-memory) is much appreciated.**
