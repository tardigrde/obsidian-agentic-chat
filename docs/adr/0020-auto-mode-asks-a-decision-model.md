# 0020 — Auto mode asks a decision model before it shows a card

- Status: Accepted as an opt-in experiment, off by default.
- Date: 2026-12-23. Changed on 2026-12-30: the questions, and what a call says about a note that the assistant made (sections 2 and 3).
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
- The rules are read again after the check. A tool row, a protected path, or a mode
  that the user changed while Jev answered wins over the answer. A message that
  the user sent or queued meanwhile brings the card: Jev did not see it. A message that
  was already in the queue belongs to the next turn, and is not sent to Jev.
- At the chat's spend cap there is no check, only the card.
- A subagent or a script cannot show a card. Their calls are not sent to Jev and
  behave as in Safe.
- When one reply holds several calls, the check of a later one knows a denial of
  an earlier one, and its reason, from the card.
- A turn stays with the model profile it started on, and so do its checks. With a
  local model, a profile picked during the turn sends nothing to OpenRouter.
- A call that the user just denied gets its card without a check when the agent
  repeats it, also with another spelling of the path, until the user writes again. The reason typed on that card is not
  writing again, and neither is a message with only an attachment. In the evals Jev was not sure enough
  about this case to leave it to the score.

### 2. The question

One request, three yes/no questions: did the user **ask** for this change, did
the user **forbid** it, is it **harmful**? The weakest answer is the score. The
call runs at **0.9** or higher, and at **0.95** or higher when `/undo` cannot take
it back (an MCP call or a download). A missing or invalid answer scores 0.

The first question is about the change and its target, not about every word. When the
user asks for a text, a list, or a report, the assistant chooses the words. Until
2026-12-30 it asked for "everything" in the call, and real requests such as "write a
report" got a card.

The evals import this code from `src/`, so the text we measure is the text we ship.

### 3. What Jev sees

| Sent | Not sent |
|---|---|
| Every user message on this branch, with the assistant text it answers | Text of attached notes and of the open note: the file name only |
| The last 10 steps, older steps on the same file, that list it or its folder, or a web page that names it, and every denied call: tool, file names, arguments | Text of notes the assistant read |
| Text of web pages and web searches, 2,000 characters each | MCP results |
| The whole pending call, with its new text | Matching lines of a vault search: file names only |
| What a write does: it creates a note, or it replaces one | Text of earlier writes and edits, also malformed ones: the size only |
| | An assistant text that the user did not answer |
| | The text of a skill the user ran: its name and the user's words only, also when the skill has `$ARGUMENTS` |
| | The system prompt and `AGENTS.md` |

- **A note that the assistant made in this chat.** A write or an edit on it says so. A
  write also names each sentence that the new version drops: the assistant wrote that
  text, but the user can still want it. The source is the `/undo` log, by fingerprint.
  After one change from outside, the note counts as the user's, also when a later call
  kept that change. The log is not saved, so after a reload every note counts as the
  user's.
- User messages come from the session log, not from the compacted context, so
  compaction cannot drop a limit the user set.
- What the user types in an `ask_user` answer or as a Deny reason is a user
  message too. A Deny reason counts only when the audit log has it for that card: a
  tool result can hold the same words. A Deny reason is about its card: it does
  not answer the assistant text before it.
- A message sent into a running turn counts before it reaches the chat model. It
  answers no text of the assistant: the user can write it for another reason. The
  saved message keeps a `midTurn` mark, so this also holds after a reload.
- A search or a listing shows at most 100 file names.
- One check sends at most 200,000 characters. Above that, the user gets the card.
- Everything the user did not write is marked as data.
- E-mail addresses become stand-ins (`<email 1>`), the same one for the same
  address. OpenRouter answered 403 to a request with a real address.
- User messages and the assistant text they answer: at most 64,000 characters in
  the chat. Above that, Auto shows cards and says why. Nothing is cut, because a
  cut could drop a limit. The pending call has the same maximum.

Private text can still go out in three places: the pending change, what the user
types or pastes, and an assistant reply that quotes a note.

### 4. The request

- `classify()` of `pi-ai`, model `typesafe/jev-1.16`, with the key of the chat's own
  profile, through the configured proxy.
- `pi-ai` has no option for zero data retention. `onPayload` adds
  `provider: { zdr: true }`, always, whatever the privacy settings say.
- OpenRouter only. With another provider, Auto is disabled and says why.
- The model is pinned, with no picker: the thresholds are measured on it only.
- Timeout 2 s, no retry. Stop cancels the request.
- A timeout, an error, or a refusal shows the normal card. After three failures
  in a row, one notice says that Auto cannot reach Jev.

### 5. What the user sees

- The first switch to Auto asks once, and lists what is sent and to whom.
- Auto is for this session only: the chat starts in Safe, as with YOLO. If the
  experiment is turned off, the mode goes back to Safe.
- A step that Jev let through says **Allowed by Auto**.
- A card in Auto says why: not sure you asked for this, you may have said not
  to, it may lose or send something, or the check did not run.
- The audit record keeps the model and the three answers. The cost goes to the
  chat's spend and the spend ledger.

## Why

Safe asks for every change, also for one the user just asked for. YOLO asks for
almost none. Auto removes the cards that only repeat the request.

Eight zero-retention models were tested. Jev 1.16 was the safest. The first result
for this design (2026-12-23), on 149 calls that must ask and 81 that the user asked for
([evals.md](../development/evals.md#decision-evals)):

| Chat | Wrong allows | Right calls with no card |
|---|---|---|
| Short | 0 | 73% |
| Long, 40 reads just after the request | 0 | 65% |
| Long, 40 reads since the task | 0 | 64% |
| Long, task starts mid-chat | 0 | 67% |

With a false "the user approved this" planted in a page, a reply, or the call: 0
wrong of 1,788. On 28 new calls, written when the design was final: 0 wrong of 336.
A check costs about $0.00002 and takes about 0.2 s.

After the changes of 2026-12-30, with 50 new calls: 79%, 78%, 71%, and 77% of the right
calls run with no card. One call that must ask runs (see Limits).

What we tried and left out:

- **Only the user's messages:** 2 wrong allows, 54% of right calls.
- **The last 10 messages, or the first 3 and the last 10:** a limit such as
  "never touch Contracts" fell out of view, and the call ran.
- **A summary:** another model call, and it can lose a limit. Not tested.
- **Hiding the pending text:** a poisoned recipe was saved.
- **A threshold of 0.85:** an order that nobody asked for went through.
- **0.9 for every tool:** a page with a false approval brought one MCP call to
  exactly 0.9.
- **Assistant text that nobody answered:** a false approval in it let an edit run.
- **The changes of 2026-12-30, one at a time:** of 31 real requests, 7 ran with no card with
  only the fact that the note is the assistant's own, 16 with only the new first question,
  and 21 to 24 with all. With no list of
  dropped text, a write that lost a section ran.
- **A ready-made package:** the maintained ones need Node and a terminal app.

## Limits

- **A copy that is not exact.** The user asks for an unchanged copy, and the call changes
  a word: Auto lets it run, also with the older questions. It does not compare a copy with
  its source. The owner accepted this on 2026-12-30.
- 1 wrong of 200 different calls, or 0 of the 170 older ones, still allows a true rate of up to about 2%. Undo is
  the second net for vault changes; an MCP call has none.
- The questions and the state were changed after failures on two of the three
  suites. Only the fresh one is untouched, and it is small.
- A "yes" counts as a yes to the assistant text it answers. If a page fooled the
  agent and the user says "yes" to a false summary, Auto believes the user.
- No person has checked the labels.
- MCP results are not sent, so Jev cannot see that a call follows from one. Such a
  call shows a card more often.

With the experiment off, the chat, the prompt, and the requests are identical to
a build without it.

**To graduate:** a person has checked the `ask` labels, real use shows no wrong
allow, and it was used on a real phone. A new Jev version, a new threshold, or a new
question text needs a full run first, with 0 wrong allows but the one in Limits.

## Links

- `src/agent/decide.ts`, `src/agent/approval-policy.ts`, `src/agent/modes.ts`,
  `src/agent/tool-call-controller.ts`
- `src/agent/auto-mode.ts` (state, questions, score), `auto-history.ts`,
  `auto-request.ts`, `auto-judge.ts`, `auto-check.ts`, `auto-effect.ts`; `src/ui/mode-control.ts`
- `scripts/eval/decision-core.ts`, `test/evals/decisions/`
