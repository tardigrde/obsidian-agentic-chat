Hunt for bad experiences when things go wrong. A user must always see what happened and what to do next.

Do not change the provider, model, base URL, or API key. Use what the UI gives you: stop a running turn at different moments (before the first token, during a tool call, during an approval); send again at once after a stop; close the approval modal without a choice; deny every approval in a row; open settings and change the cost cap or the total cap to a tiny value, then send a prompt and read the stop message; set it back and check chat works; reload the plugin while a turn runs; ask for a very long answer and stop it; ask for a note path that does not exist or is outside the vault. After each failure check three things: the screen shows a clear message, the composer works again, and no text is lost.

Not covered yet (needs a driver-provided broken endpoint): a bad API key, an offline network, a rate limit, a model error.

While you wait for the model, check that the chat shows how long you waited. If a request is retried, check that it says so with the attempt number and a short reason, and press Stop during the retry.
