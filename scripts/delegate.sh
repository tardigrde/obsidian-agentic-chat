#!/usr/bin/env bash
# Run a headless opencode reviewer or researcher. The lead agent implements and
# fixes; a delegate only reviews or researches (#393 T26).
#
#   npm run delegate -- review   <pr> <worktree> "<focus>"
#   npm run delegate -- research <name> "<question>"
#
# review:   read-only verify-pr review of a PR in its worktree, after ci and
#           e2e pass at its head. The model may write only
#           logs/delegate/review-<pr>.json (its proven findings);
#           scripts/verdict.mjs turns that into the verdict, which is posted
#           and gated by the `review` check: one verdict per head (BRAIN-44 P3).
# research: read-only question about the code in the main checkout; may write
#           only logs/delegate/research-<name>.md.
#
# Sandbox: `opencode run --standalone` with OpenCode V2 `permissions` rules in
# OPENCODE_CONFIG_CONTENT (see scripts/delegate-config.mjs). Without --standalone
# the shared background service ignores the client's env, so no rule applies.
# Known limit: allowed commands like `npm run verify` run repository code.
#
# Model: DELEGATE_MODEL (default opencode-go/deepseek-v4.1-flash, flat-rate).
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: npm run delegate -- <subcommand> ...

Subcommands:
  review   <pr> <worktree> "<focus>"   agent review of a PR; posts the verdict
  research <name> "<question>"         read-only research; writes a report
EOF
}

case "${1:-}" in
  -h | --help | help) usage; exit 0 ;;
esac

ROOT=$(git rev-parse --show-toplevel)
MAIN=$(git -C "$ROOT" worktree list --porcelain | sed -n '1s/^worktree //p')
TREES="$(dirname "$MAIN")/$(basename "$MAIN")-worktrees"
MODEL=${DELEGATE_MODEL:-opencode-go/deepseek-v4.1-flash}
REVIEWER="opencode $(basename "$MODEL")"

die() { echo "delegate: $*" >&2; exit 1; }
# A review that fails after it started leaves a trace on the PR: the last 20 log lines.
die_review() { # <message>
  local tail_text=""
  [[ -f "${LOG:-}" ]] && tail_text=$(tail -n 20 "$LOG" | node "$ROOT/scripts/redact-log.mjs")
  printf 'Agent review did not finish: %s\n\n```\n%s\n```\n' "$1" "$tail_text" > "$W/logs/delegate/failure-$PR.md"
  gh pr comment "$PR" --body-file "$W/logs/delegate/failure-$PR.md" > /dev/null 2>&1 || true
  die "$1"
}
name_ok() { [[ "$1" =~ ^[A-Za-z0-9._-]+$ ]] || die "bad name: $1"; }
tree() {
  name_ok "$1"
  local w="$TREES/$1"
  [ -d "$w" ] || die "no worktree $w (npm run worktree:new -- $1)"
  echo "$w"
}

# Sandbox rules live in scripts/delegate-config.mjs (unit-tested): read-only,
# one writable file.
config() { # <edit-resource, relative to the run directory>
  node "$ROOT/scripts/delegate-config.mjs" permissions review "$MAIN" "$1"
}

run() { # <dir> <title> <config> <prompt-file> <log>
  local dir=$1 title=$2 config_content=$3 prompt_file=$4 log_file=$5
  # gitGuardEnv: git ignores fsmonitor and hooks for the delegate's whole process tree.
  # Redact before tee: a child that prints its environment must not reach a log.
  (cd "$dir" && eval "$(node "$ROOT/scripts/delegate-config.mjs" git-env)" && \
    OPENCODE_CONFIG_CONTENT="$config_content" opencode run --standalone --archived \
    --title "$title" --model "$MODEL" < "$prompt_file" 2>&1 | node "$ROOT/scripts/redact-log.mjs" | tee "$log_file")
}

# Post the verdict, then re-run the `review` check: a comment does not trigger it.
post_verdict() { # <pr> <file> <head>
  local pr=$1 file=$2 head=$3 run_id
  # A reviewer may paste a log into a finding; redact before it becomes a comment.
  node "$ROOT/scripts/redact-log.mjs" --file "$file" --in-place
  gh pr comment "$pr" --body-file "$file" > /dev/null
  run_id=$(gh run list --workflow review.yml --commit "$head" --limit 1 --json databaseId -q '.[0].databaseId')
  if [[ -n "$run_id" ]]; then gh run rerun "$run_id" > /dev/null || echo "delegate: re-run review job $run_id by hand" >&2; fi
}

# Exit 0 when ci and e2e passed at the PR's current head.
ci_green() { # <pr>
  local passed
  passed=$(gh pr checks "$1" --json name,bucket -q '[.[] | select(.bucket == "pass") | .name] | join(",")')
  [[ ",$passed," == *",ci,"* && ",$passed," == *",e2e,"* ]]
}

# Exit 0 when a verdict for this head is already on the PR (the first one is final).
has_verdict() { # <pr> <short-head>
  local pr=$1 head=$2
  local bodies; bodies=$(gh pr view "$pr" --json comments -q '.comments[].body')
  grep -qE "^Head: \`?$head" <<< "$bodies" && return 0
  # A verdict at an older head with the same diff (patch-id) still counts.
  [[ -n "${PATCH:-}" ]] && grep -qE "^Patch: \`?$PATCH" <<< "$bodies"
}

do_review() { # <pr> <worktree-name> <focus>
  PR=$1; tree "$2" > /dev/null  # the named worktree must exist; it is not touched
  PR_HEAD=$(gh pr view "$PR" --json headRefOid -q .headRefOid)
  # Check out the PR head itself: the worktree needs no tracking branch.
  # A worktree with tracked changes refuses the checkout, so nothing is lost.
  # The review runs in a temporary worktree, never in the author's worktree: its
  # HEAD, branch, and local changes stay as they are.
  git -C "$MAIN" fetch -q origin "pull/$PR/head" || die "cannot fetch the head of PR #$PR"
  REVIEW_TREE=$(mktemp -d "${TMPDIR:-/tmp}/review-$PR.XXXXXX")
  git -C "$MAIN" worktree add -q --detach "$REVIEW_TREE" "$PR_HEAD" || die "cannot check out ${PR_HEAD:0:7} in $REVIEW_TREE"
  ln -s "$MAIN/node_modules" "$REVIEW_TREE/node_modules" 2>/dev/null || true
  # Keep the logs: copy them back before the temporary worktree goes.
  trap 'mkdir -p "$MAIN/logs/delegate"; cp -f "$W"/logs/delegate/* "$MAIN/logs/delegate/" 2>/dev/null; git -C "$MAIN" worktree remove --force "$REVIEW_TREE" >/dev/null 2>&1' EXIT
  W=$REVIEW_TREE; mkdir -p "$W/logs/delegate"
  HEAD=$(git -C "$W" rev-parse HEAD)
  # The diff key: a verdict stays valid at any head with the same diff (git patch-id).
  PR_BASE=$(gh pr view "$PR" --json baseRefOid -q .baseRefOid)
  git -C "$MAIN" fetch -q origin main || die "cannot fetch main"
  PATCH=$( (git -C "$W" diff --binary "$PR_BASE...$HEAD" | git patch-id --verbatim | cut -d' ' -f1) 2>/dev/null || true)
  [ "$HEAD" = "$PR_HEAD" ] || die "worktree head ${HEAD:0:7} is not PR head ${PR_HEAD:0:7}"
  ci_green "$PR" || die "ci and e2e have not both passed at ${HEAD:0:7}; review after they are green"
  if has_verdict "$PR" "${HEAD:0:7}"; then
    die "PR #$PR already has a verdict at ${HEAD:0:7}; the first one is final (push a fix for a new head)"
  fi
  OUT="logs/delegate/review-$PR.json"
  VERDICT="$W/logs/delegate/verdict-$PR.md"
  PROMPT="$W/logs/delegate/review-$PR.md"; LOG="$W/logs/delegate/review-$PR.log"
  rm -f "$W/$OUT" "$VERDICT"
  # The reviewer may not call `gh`, so wait for the finder here and write its state and
  # its findings for this head to one file (DELEGATE_OPENCODE_WAIT seconds, default 1800;
  # the finder action itself stops at 25 minutes).
  BOT="$W/logs/delegate/opencode-$PR.md"
  (cd "$W" && DELEGATE_OPENCODE_WAIT=${DELEGATE_OPENCODE_WAIT:-1800} node "$ROOT/scripts/delegate-opencode.mjs" "$PR" "$BOT" --head "$HEAD") \
    || echo "OpenCode job: unknown
The finder step crashed. The findings were NOT read." > "$BOT"
  cat > "$PROMPT" <<EOF
You are the verifier. You did not write this change. Work in $W (head $HEAD).
Read AGENTS.md and .agents/skills/verify-pr/SKILL.md first and follow verify-pr.
Do not edit any repo file. Do not run live chaos, opencode, or any live model call.
Do not start Obsidian: no e2e, \`verify -- app\`, dogfood, eval, or explore. Allowed:
\`npm run verify -- check --no-app\`, \`npx vitest\`, \`node scripts/verify-witness.mjs\`, git, and reading files.
ci and e2e already passed at this head; do not re-run the whole suite.

Review PR #$PR (gh pr view $PR; git diff origin/main...HEAD).
Focus: $3
1. Prove the witness: for a src/ change, the test must fail ON AN ASSERTION without the src change
   (node scripts/verify-witness.mjs --base origin/main --test-file <t> --src <s>).
2. Read logs/delegate/opencode-$PR.md: the finder's findings. Confirm or reject EACH one by running
   something (a test, a script, a command). Reading code is not proof.
3. Add your own findings the same way: each one needs a command you ran and its output.
4. Decide whether runtime behavior changes. "none" only for a refactor you checked against the diff.

Shell output redirection (>) is denied; read files with the read tool.
Write ONLY this JSON to $OUT with the edit tool (no other text):
{
  "behaviorChange": "none" | "<one line>",
  "witness": "<result, for example PASS (2 failed reverted), or why none is needed>",
  "findings": [
    { "source": "finder" | "own", "file": "src/x.ts", "line": 12, "claim": "<the risk, one line>",
      "status": "confirmed" | "rejected", "blocks": true | false,
      "command": "<the command you ran>", "output": "<the lines of its output that decide it>" }
  ]
}
"blocks": true only for a confirmed bug that must not merge. Do not write a verdict: a script
computes it from your findings.
EOF
  status=0
  run "$W" "review $PR" "$(config "$OUT")" "$PROMPT" "$LOG" || status=$?
  [[ -f "$W/$OUT" ]] || die_review "no review written (exit $status); see logs/delegate/review-$PR.log in the main checkout"
  [[ "$status" -eq 0 ]] || echo "delegate: WARNING reviewer exited $status; the review may be partial" >&2
  node "$ROOT/scripts/verdict.mjs" --review "$W/$OUT" --finder "$BOT" --head "$HEAD" --patch "$PATCH" \
    --reviewer "$REVIEWER" --out "$VERDICT" > /dev/null \
    || die_review "the review is not complete (see the lines above); nothing was posted. Run the review again."
  echo "verdict: $VERDICT"; head -n 1 "$VERDICT"
  post_verdict "$PR" "$VERDICT" "$HEAD"
  return "$status"
}

do_research() { # <name> <question>
  name_ok "$1"; mkdir -p "$MAIN/logs/delegate"
  OUT="logs/delegate/research-$1.md"
  PROMPT="$MAIN/logs/delegate/research-$1.prompt.md"; LOG="$MAIN/logs/delegate/research-$1.log"
  rm -f "$MAIN/$OUT"
  cat > "$PROMPT" <<EOF
You are a research agent. Work read-only in $MAIN. Do not edit any repo file and
do not make a live model call. Read AGENTS.md first.

Question: $2

Answer with evidence: file:line for every claim, the commands you ran and their
output. Say what you could not check. Write the answer to $OUT (relative to the
checkout) with the edit tool. Shell output redirection (>) is denied.
EOF
  status=0
  run "$MAIN" "research $1" "$(config "$OUT")" "$PROMPT" "$LOG" || status=$?
  [ -f "$MAIN/$OUT" ] || die "no report written (exit $status); see $LOG"
  echo "report: $MAIN/$OUT"
  return "$status"
}

cmd=${1:-}; shift || true
case "$cmd" in
  review)
    [ $# -eq 3 ] || die "usage: review <pr> <worktree> \"<focus>\""
    do_review "$1" "$2" "$3"
    ;;
  research)
    [ $# -eq 2 ] || die "usage: research <name> \"<question>\""
    do_research "$1" "$2"
    ;;
  *) usage >&2; exit 1 ;;
esac
