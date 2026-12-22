Exercise Scripts, the experiment where one `run_script` call runs a small program that calls several read-only tools.

First open the settings, tab Agent, section Experimental, and turn Scripts on. Then set the "Inspect vault" approval row to Ask, so a script shows its card. The agent picks a script when a task needs many reads, so ask for joins and counts and name the tool: "Use one script: list the notes in the vault, read the properties of each, and count the notes per tag", "Use one script to find notes that link to a missing note", "Use one script to read every note and list the ones over 100 words".

On the card check: it names the script and every tool, the source opens, the text fits, and the buttons work. Allow one, deny one with a reason, use "Allow in this chat" on one and check that the next script with the same tools does not ask and that a script with a new asking tool does ask. Leave one card open while you type in the composer, open the settings, and change the tab.

While a script runs, type in the composer, then press Stop. Ask for a script that loops for ever ("a script with while(true)") and stop it. Ask for a script that calls write or delete, a script that reads a note on the ignore list, a script that calls a tool it did not declare, and a script with a syntax error: each must fail with a clear message, and no note may change. Open the step of a finished script and check that it shows the summary, the source, and each call, with the failed ones.

Then break the flow: turn Scripts off while a chat has old scripts in it, reload the plugin, run /compact, reopen the chat, change the model of the chat, and ask a subagent to run a script (it must not have the tool). The old steps must still read well. A script must never change a note.

Do not change the provider, model, base URL, or API key.
