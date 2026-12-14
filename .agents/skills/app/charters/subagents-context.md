Exercise subagents and what the model receives as context (the SUB journey).

Ask the assistant to explore the vault with a subagent. Check that the call returns at once, the subagent shows its own status and Stop button, and stopping the parent turn does not stop it. Ask for several subagents at once and look for a clear message at the limit. Attach notes of different sizes with @-mentions, attach a note on the ignore list, and ask about the active note. Check that answers list the notes they read as chips. A subagent must never show an approval card: ask it to write and check that the write is refused with a clear message.

Start a subagent over the Library folder and stop it while it runs; check its row, the headline, and /usage. Turn on web access in the settings and ask to fetch https://example.com/ , then a URL with a user name and password.
