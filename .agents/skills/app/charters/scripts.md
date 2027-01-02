Exercise Scripts, the experiment where one `run_script` call runs a small program. The program reads the vault, and can plan changes that one card shows before they are made.

First open the settings, tab Agent, section Experimental, and turn Scripts on. Stay in Safe mode. Name the tool in each request ("Use one script: ..."), or the agent may use direct calls.

Changes (most of the run). Ask for work on several notes at once: "Use one script: set status: done in every note of a folder", "create five notes with a title and a link to each other", "move these notes to Archive and add a tag", "replace a word in every note", "delete these two notes and replace the text of a third one". No note may change before you allow the card. On the card check: the counts are right, every change is listed, a row opens and shows the real difference, deletes and replaced notes are open, the text fits, and the buttons work. Allow one list, then open the notes and compare them with the card. Deny one with a reason: no note changes. Leave one card open, change one of its notes by hand, then allow it: nothing may be made, and the chat must say why. Use "Allow small script edits in this chat" once: a small next list does not ask, a list with a delete does ask.

Undo. Allow a list with a move, then run /undo at once, before any other change: every change of that script goes back, also links in other notes, and the chat says so. Then allow a new list, change one of its notes by hand, and run /undo: your text stays and the chat names the note. Run /undo again and read what it says.

Stop and failures. Press Stop while a script runs: the step shows that it stopped, and nothing changed. Press Stop while its changes are made: the step and the answer give the true number of changes. Ask for a script that loops for ever, one with a syntax error, one that reads or changes a note on the ignore list, one that deletes a folder, one that calls a tool it did not name, and one that plans two edits of one note: each fails with a clear message and changes nothing.

Reading. Set the approval rows "Inspect vault" and "Read file" to Ask, so a script that only reads shows the card before the run. Check that it names the script and its tools and that the source opens. Ask for joins and counts ("count the notes per tag", "find notes that link to a missing note") and check one answer yourself. Set both rows back (a subagent cannot ask, so its script would be refused), then ask a subagent to count something with a script: it may read, and it must not change a note.

Then break the flow: turn Scripts off while a chat has old scripts in it, reload the plugin with a card open, run /compact, reopen the chat. The old steps must still read well, and a card that was open must not make changes later.

Do not change the provider, model, base URL, or API key.
