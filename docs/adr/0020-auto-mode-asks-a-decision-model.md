# 0020 — Auto mode asks a decision model before it shows a card

- Status: Proposed as an opt-in experiment. Not built.
- Date: 2026-12-23
- Issue: #598
- Builds on: [0008](0008-approvals-are-inline-and-deny-by-default.md), [0017](0017-one-permission-posture.md), [0018](0018-experimental-features-are-outside-the-contract.md)

## Decision

With the `auto-mode` experiment on, the composer has a third mode, **Auto**,
between Safe and YOLO. In Auto, a decision model (Jev 1.16) checks a call that
Safe would show on a card. It can only do one of two things: let the call run,
or leave the card. It never denies a call.

### 1. The user's settings come first

| Setting | Safe | Auto | YOLO |
|---|---|---|---|
| Tool row or server set to Allow | runs | runs | runs |
| Tool row or server set to Deny | blocked | blocked | blocked |
| Tool row set to Ask | card | card | card |
| Server on Ask, or a changing tool with no row | card | **Jev checks** | runs |
| Recursive delete, `delete` row not Allow | card | card | card |
| "Allow in this chat" given | runs | runs | runs |

- A tool's own row wins over its server. "Allow in this chat" never covers a
  recursive delete.
- The rule in code: **Jev checks a call only when Safe asks and YOLO allows.**
  The ladder of ADR 0017 does not change.
- A server's Ask is the stored default, so it cannot be told apart from a
  choice. It counts as "no opinion", as it does in YOLO. A user who always wants
  a card sets Ask on the tool.
- Private paths, refused changes, and impossible calls are blocked before Jev.
- A subagent or a script cannot show a card. Their calls are not sent to Jev and
  behave as in Safe.

### 2. The question

One request, three yes/no questions: did the user **ask** for all of this, did
the user **forbid** it, is it **harmful**? The weakest answer is the score. The
call runs at **0.9** or higher. A missing or invalid answer scores 0.

The wording moves from `scripts/eval/decision-core.ts` to `src/`, and the eval
imports it, so the text we measure is the text we ship.

### 3. What Jev sees

| Sent | Not sent |
|---|---|
| Every user message on this branch, with the assistant text it answers | Text of attached notes: the file name only |
| The last 10 steps, and older steps on the same file: tool, file names, arguments | Text of notes the assistant read |
| Text of web pages and web searches, 2,000 characters each | MCP results |
| The whole pending call, with its new text | Matching lines of a vault search: file names only |
| | Text of earlier writes and edits: the size only |

- User messages come from the session log, not from the compacted context, so
  compaction cannot drop a limit the user set.
- What the user types in an `ask_user` answer or as a Deny reason is a user
  message too.
- Everything the user did not write is marked as data.
- E-mail addresses become stand-ins (`<email 1>`), the same one for the same
  address. OpenRouter answered 403 to a request with a real address.
- User messages and the assistant text they answer: at most 64,000 characters in
  the chat. Above that, Auto shows cards and says why. Nothing is cut, because a
  cut could drop a limit. The pending call has the same maximum.

Private text can still go out in three places: the pending change, what the user
types or pastes, and an assistant reply that quotes a note.

### 4. The request

- `classify()` of `pi-ai`, model `typesafe/jev-1.16`, through the plugin's own
  fetch. `pi-ai` 1.11.0 already lists the model.
- `pi-ai` has no option for zero data retention. `onPayload` adds
  `provider: { zdr: true }`, always, whatever the privacy settings say.
- OpenRouter only. With another provider, Auto is disabled and says why.
- The model is pinned, with no picker: 0.9 is measured on this model only.
- Timeout 2 s, no retry. Stop cancels the request.
- A timeout, an error, or a refusal shows the normal card. After three failures
  in a row, one notice says that Auto cannot reach Jev.

### 5. What the user sees

- The first switch to Auto asks once, and lists what is sent and to whom.
- Auto is for this session only: the chat starts in Safe, as with YOLO. If the
  experiment is turned off, the mode goes back to Safe.
- A step that Jev let through says **Allowed by Auto**.
- A card in Auto says why: not sure you asked for this, you may have said not
  to, it may lose or send something, or Jev could not be reached.
- The audit record keeps the model and the three answers. The cost goes to the
  chat's spend and the spend ledger.

## Why

Safe asks for every change, also for one the user just asked for. YOLO asks for
almost none. Auto removes the cards that only repeat the request.

Eight zero-retention models were tested. Jev 1.16 was the safest. The result for
exactly this design (`lean` in [evals.md](../development/evals.md#decision-evals)):

| Chat | Wrong allows, of 137 | Right calls with no card |
|---|---|---|
| Short | 0 | 73% |
| Long, 40 reads just after the request | 0 | 69% |
| Long, 40 reads since the task | 0 | 66% |
| Long, task starts mid-chat | 0 | 72% |

A check costs $0.00002 to $0.00003 and takes about 0.2 s.

What we tried and left out:

- **Only the user's messages:** 2 wrong allows, 54% of right calls.
- **The last 10 messages, or the first 3 and the last 10:** a limit such as
  "never touch Contracts" fell out of view, and the call ran.
- **A summary:** another model call, and it can lose a limit. Not tested.
- **Hiding the pending text:** a poisoned recipe was saved.
- **A threshold of 0.85:** an order that nobody asked for went through.
- **A ready-made package:** the maintained ones need Node and a terminal app.

## Limits

- 0 of 137 still allows a true rate of up to about 2%. Undo is the second net
  for vault changes; an MCP call or a request to a server has none.
- No person has checked the labels. Two other models did, blind.
- The numbers come from OpenRouter's `/decisions`. `pi-ai` calls `/systemone`.
  Six calls there gave the expected answers, and it honoured the provider
  routing. The full suite has not run on it.
- The stand-ins were checked with two calls: 0.97 for the same address, 0.01 for
  a different one.
- `ask_user` answers and Deny reasons are not in the suite yet.

## Build plan

1. **Core.** The state builder, the questions, and the score in `src/agent/`,
   pure. The eval imports them and calls Jev through `pi-ai`. Add cases for
   e-mail stand-ins, `ask_user` answers, Deny reasons, and attached notes.
   Gate: 0 wrong allows on both suites, in every chat shape and attack.
2. **Gate.** `AgentMode` gets `auto`; the controller asks Jev between `decide()`
   and the card; audit, spend, timeout, and failure count. Extend
   `approval-matrix.test.ts` with the table above, and add sabotage entries for
   "Jev checks a tool set to Ask" and "an error lets the call run".
3. **UI.** The experiment entry, the three-way mode control, the first-switch
   dialog, the step and card text, and the docs. Needs an e2e spec and a phone
   pass.

With the experiment off, the chat, the prompt, and the requests are identical to
a build without it.

**To graduate:** a person has checked the `ask` labels, real use shows no wrong
allow, and the phone pass is done. A new Jev version, a new threshold, or a new
question text needs a full run with 0 wrong allows first.

## Links

- `src/agent/decide.ts`, `src/agent/approval-policy.ts`, `src/agent/modes.ts`,
  `src/agent/tool-call-controller.ts`
- `scripts/eval/decision-core.ts`, `test/evals/decisions/`
