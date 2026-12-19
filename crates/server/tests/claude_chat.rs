//! The Claude chat (docs/design.md §47, Issue #960): the hub and the
//! WebSocket / list routes over a real TCP listener, with a fake `claude`
//! (a shell script speaking stream-json) as `[suggestions].command`. The real
//! `claude` is never started.

#![cfg(unix)]

use std::collections::HashSet;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;

use serpiff_core::config::{Config, SuggestionsConfig, TokenSource};
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{
    ChatCloseOutcome, ChatId, ChatResume, ChatResumeKind, ChatResumeState, NewRepo, SessionId,
    Store,
};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};
use serpiff_server::claude_chat::{ChatActivity, ClaudeChatHub};

const TIMEOUT: Duration = Duration::from_secs(20);

// == Fake `claude` ==========================================================

/// Records its argv and cwd (`argv`), the checkpointing variable (`env`), its pid (`pid`) and every stdin line
/// (`stdin`); prints an `init` at once and answers each line:
/// `needperm` asks for a permission, `hang` never answers (until an
/// interrupt), `big` says 3 MB, anything else gets a partial, an assistant
/// message and a result.
/// The argv is written to a temp file and renamed into place so that
/// `wait_for` never reads it half-written (Issue #1256).
/// A user message line carries a random uuid, so a `case` pattern needs at
/// least one letter g-z (not only `[0-9a-f-]`) or it can match the uuid by
/// chance (Issue #1259); `case_patterns_cannot_match_a_uuid` checks every fake.
const FAKE_CLAUDE: &str = r##"
D='@D@'
echo $$ > "$D/pid"
sleep 300 &
echo $! > "$D/child"
{ echo "cwd=$(pwd -P)"; printf '%s\n' "$@"; } > "$D/argv.$$" && mv "$D/argv.$$" "$D/argv"
echo "ckpt=$CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING artifact=${CLAUDE_CODE_ARTIFACT-unset}" > "$D/env"
# What a bot's id is in this process, per directory (docs/design.md §80): `botid.<cwd, / as _>`.
echo "${SERPIFF_BOT_ID-unset}" > "$D/botid.$(pwd -P | tr / _)"
# A test can have `init` say another model (`init_model`) and `initialize` answer with `models.json`.
m=fake-model; [ -f "$D/init_model" ] && m=$(cat "$D/init_model")
# The process of a scheduled run (docs/design.md §77) has `--permission-mode dontAsk`, and says so.
pm=default; case " $* " in *' dontAsk '*) pm=dontAsk ;; esac
printf '%s\n' '{"type":"system","subtype":"init","session_id":"fake-session","model":"'"$m"'","permissionMode":"'"$pm"'","cwd":"/x"}'
n=0
while IFS= read -r line; do
  # `initialize` (after the first `init`; docs/design.md §47 "エフォート") is kept apart from `stdin`, which
  # holds what a conversation says, and gets the models of `models.json` if there is one.
  case "$line" in
    *'"subtype":"initialize"'*)
      printf '%s\n' "$line" >> "$D/initialize"
      id=$(printf '%s' "$line" | sed 's/.*"request_id":"\([^"]*\)".*/\1/')
      body='{}'; [ -f "$D/models.json" ] && body=$(cat "$D/models.json")
      printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":$body}}"
      continue ;;
  esac
  printf '%s\n' "$line" >> "$D/stdin"
  # `total_cost_usd` adds up over the process, like the real one's.
  n=$((n+1))
  cost=$(awk -v n=$n 'BEGIN{print n*0.5}')
  result='{"type":"result","subtype":"success","is_error":false,"duration_ms":1234,"total_cost_usd":'$cost',"result":"ok"}'
  # A user message line carries a random uuid: a pattern must contain a letter g-z, or it can match it (#1259).
  # What the reply is chosen by: a scheduled run's prompt ends with a reminder (docs/design.md §77)
  # whose words ("change") would match a pattern, so it is cut off.
  body=$line
  case "$line" in *'---\nserpiff sent this'*) body=${line%%'---\nserpiff sent this'*} ;; esac
  case "$body" in
    *'"subtype":"rewind_files"'*)
      id=$(printf '%s' "$line" | sed 's/.*"request_id":"\([^"]*\)".*/\1/')
      case "$line" in
        *diesoon*) exit 3 ;;
        *slowrw*) continue ;;
        # Answers late (the wait for it is short in these tests).
        *latedry*) sleep 4; body='{"canRewind":true,"filesChanged":["'$(pwd -P)'/a.txt","/outside/x.txt"],"insertions":1,"deletions":2}' ;;
        *nofiles*) body='{"canRewind":false,"error":"No file checkpoint found for this message."}' ;;
        *'"dry_run":true'*) body='{"canRewind":true,"filesChanged":["'$(pwd -P)'/a.txt","/outside/x.txt"],"insertions":1,"deletions":2}' ;;
        *latestop*) sleep 2; body='{"canRewind":true,"skippedLinks":0}' ;;
        *latereal*) sleep 4; body='{"canRewind":true,"skippedLinks":0}' ;;
        *latecant*) sleep 4; body='{"canRewind":false,"error":"No file checkpoint found for this message."}' ;;
        *) body='{"canRewind":true,"skippedLinks":0}' ;;
      esac
      printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":$body}}"
      # Slow to go: it does not end when its stdin is closed.
      case "$line" in *stubborn*) sleep 30 ;; esac
      # The same, but only after the real one (not the dry run before it).
      case "$line" in
        *holdreal*) case "$line" in *'"dry_run":false'*) sleep 30 ;; esac ;;
      esac ;;
    *'"unsupported"'*) ;;
    *failmodel*)
      id=$(printf '%s' "$line" | sed 's/.*"request_id":"\([^"]*\)".*/\1/')
      printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"error\",\"request_id\":\"$id\",\"error\":\"no such model\"}}" ;;
    *'"subtype":"interrupt"'*)
      printf '%s\n' '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"interrupted"}' ;;
    *'"subtype":"set_'*|*'"subtype":"apply_flag_settings"'*)
      id=$(printf '%s' "$line" | sed 's/.*"request_id":"\([^"]*\)".*/\1/')
      printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\"}}" ;;
    *'"behavior"'*)
      printf '%s\n' '{"type":"assistant","message":{"id":"mp","content":[{"type":"text","text":"permission handled"}]}}' "$result" ;;
    # An AskUserQuestion (docs/design.md §87): two questions.
    *needask*)
      printf '%s\n' '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{"questions":[{"question":"Which fruit?","header":"Fruit","options":[{"label":"Apple","description":"a"},{"label":"Cherry","description":"c"}],"multiSelect":true},{"question":"Which color?","header":"Color","options":[{"label":"Red","description":"r"},{"label":"Blue","description":"b"}],"multiSelect":false}]},"description":"Ask","tool_use_id":"tu-1","permission_suggestions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}]}}' ;;
    *needplain*)
      printf '%s\n' '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"description":"List","tool_use_id":"tu-1"}}' ;;
    *needperm*)
      printf '%s\n' '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"description":"List","tool_use_id":"tu-1","permission_suggestions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}]}}' ;;
    *statusmode*)
      printf '%s\n' '{"type":"system","subtype":"status","status":null,"permissionMode":"plan"}' "$result" ;;
    *hang*) ;;
    # A bot's worker (docs/design.md §80) whose last message is what the bot is told.
    *lastwords*)
      printf '%s\n' '{"type":"assistant","message":{"id":"w1","content":[{"type":"text","text":"Opened PR https://example.com/pull/1"}]}}' \
        '{"type":"result","subtype":"success","is_error":false,"duration_ms":10,"total_cost_usd":0.1,"result":"Opened PR https://example.com/pull/1"}' ;;
    # Scheduled runs (docs/design.md §77): a quiet answer, one with denials, a failed one, one
    # that never answers, one whose process ends. (`hang` is in the reminder's "change".)
    *quietrun*)
      printf '%s\n' '{"type":"assistant","message":{"id":"q1","content":[{"type":"text","text":"Nothing new. NO_REPLY"}]}}' \
        '{"type":"result","subtype":"success","is_error":false,"duration_ms":10,"total_cost_usd":0.1,"result":"Nothing new. NO_REPLY"}' ;;
    *denyrun*)
      printf '%s\n' '{"type":"assistant","message":{"id":"d1","content":[{"type":"text","text":"I could not edit SOUL.md."}]}}' \
        '{"type":"result","subtype":"success","is_error":false,"duration_ms":10,"total_cost_usd":0.1,"result":"I could not edit SOUL.md.","permission_denials":[{"tool_name":"Edit","tool_use_id":"tu-d1","tool_input":{"file_path":"'$(pwd -P)'/SOUL.md"}},{"tool_name":"Bash","tool_use_id":"tu-d2","tool_input":{"command":"touch t.txt\nrm x"}}]}' ;;
    # A look-around (docs/design.md §84) that ends its reply with two suggestions.
    *suggestrun*)
      printf '%s\n' '{"type":"assistant","message":{"id":"s1","content":[{"type":"text","text":"Two things.\n\n```serpiff-suggestions\n[{\"title\":\"Fix CI of #1390\",\"why\":\"A type error\",\"ask\":\"Have a worker fix it\"},{\"title\":\"Answer Bob\",\"why\":\"Asked yesterday\",\"ask\":\"Draft an answer\"}]\n```"}]}}' \
        '{"type":"result","subtype":"success","is_error":false,"duration_ms":10,"total_cost_usd":0.1,"result":"Two things.\n\n```serpiff-suggestions\n[{\"title\":\"Fix CI of #1390\",\"why\":\"A type error\",\"ask\":\"Have a worker fix it\"},{\"title\":\"Answer Bob\",\"why\":\"Asked yesterday\",\"ask\":\"Draft an answer\"}]\n```"}' ;;
    *failrun*)
      printf '%s\n' '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"it broke\nbadly"}' ;;
    *askrun*)
      printf '%s\n' '{"type":"control_request","request_id":"req-ask","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"description":"List","tool_use_id":"tu-ask"}}' ;;
    *cmdsrun*)
      printf '%s\n' '{"type":"system","subtype":"commands_changed","commands":[{"name":"fresh","description":"New","argumentHint":""}]}' "$result" ;;
    *stallrun*) ;;
    *exitrun*) exit 3 ;;
    # Two turns with a pause between, and nobody asked for the second.
    *twoturns*)
      printf '%s\n' "$result"
      sleep 2
      printf '%s\n' '{"type":"assistant","message":{"id":"t2","content":[{"type":"text","text":"more"}]}}'
      sleep 2
      printf '%s\n' "$result" ;;
    # A task outlives the turn, then ends.
    *taskend*)
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[{"id":"t1"}]}' "$result"
      sleep 2
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[]}' ;;
    # A task outlives the turn; when it ends the parent goes on by itself and says its result
    # (docs/design.md §80).
    *taskcont*)
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[{"id":"t1"}]}' "$result"
      sleep 1
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[]}'
      sleep 1
      printf '%s\n' '{"type":"assistant","message":{"id":"tc","content":[{"type":"text","text":"The task is done"}]}}' \
        '{"type":"result","subtype":"success","is_error":false,"duration_ms":10,"total_cost_usd":0.2,"result":"The task is done: PR https://example.com/pull/2"}' ;;
    # The same, but the second `result` has no text.
    *taskempty*)
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[{"id":"t1"}]}' "$result"
      sleep 1
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[]}'
      sleep 1
      printf '%s\n' '{"type":"assistant","message":{"id":"te","content":[{"type":"tool_use","id":"tu-e","name":"Read","input":{}}]}}' \
        '{"type":"result","subtype":"success","is_error":false,"duration_ms":10,"total_cost_usd":0.2,"result":""}' ;;
    # Answers, then ends by itself.
    *dieafter*)
      printf '%s\n' "$result"
      sleep 2
      exit 0 ;;
    # Background tasks (sub-agents) come and go while the turn is over.
    *addtask*)
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[{"id":"t1"}]}' "$result" ;;
    *cleartask*)
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[]}' ;;
    # Answers, then no longer reads its stdin: only a kill ends it.
    *nolisten*)
      printf '%s\n' "$result"
      while :; do sleep 1; done ;;
    # (`authtask`: a background task is still running when it fails.)
    *authtask*)
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[{"id":"t1"}]}' \
        '{"type":"assistant","error":"authentication_failed","is_api_error_message":true,"message":{"model":"<synthetic>","content":[{"type":"text","text":"Not logged in · Please run /login"}]},"parent_tool_use_id":null}' \
        '{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","result":"Not logged in · Please run /login"}' ;;
    # An API failure and the `result` that ends the turn, as the real one's.
    *authfail*)
      printf '%s\n' '{"type":"assistant","error":"authentication_failed","is_api_error_message":true,"message":{"model":"<synthetic>","content":[{"type":"text","text":"Not logged in · Please run /login"}]},"parent_tool_use_id":null}' \
        '{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","result":"Not logged in · Please run /login"}' ;;
    *ratelim*)
      printf '%s\n' '{"type":"assistant","error":"rate_limit","is_api_error_message":true,"message":{"model":"<synthetic>","content":[{"type":"text","text":"Rate limited"}]},"parent_tool_use_id":null}' \
        '{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","result":"Rate limited"}' ;;
    *usage1*)
      printf '%s\n' '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1795028400,"rateLimitType":"seven_day","unifiedWindows":{"seven_day":{"utilization":0.02,"resetsAt":1795028400,"status":"allowed"},"five_hour":{"utilization":0.12,"resetsAt":1795000000,"status":"allowed"}}}}' "$result" ;;
    *usage2*)
      printf '%s\n' '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":1795100000,"utilization":0.85,"rateLimitType":"seven_day_opus","unifiedWindows":{"seven_day":{"utilization":0.05,"resetsAt":1795028400,"status":"allowed"}}}}' "$result" ;;
    *unsup*)
      printf '%s\n' '{"type":"control_request","request_id":"hook-1","request":{"subtype":"hook_callback"}}' ;;
    # A sub-agent runs: its messages are not for the replay, its state is.
    *subagent*)
      printf '%s\n' '{"type":"system","subtype":"task_started","task_id":"ag1","tool_use_id":"tu-a","description":"read a","subagent_type":"general-purpose","is_backgrounded":false,"spawn_depth":1,"task_type":"local_agent"}' \
        '{"type":"user","parent_tool_use_id":"tu-a","agent_id":"ag1","uuid":"c1","message":{"role":"user","content":[{"type":"text","text":"read a"}]}}' \
        '{"type":"stream_event","parent_tool_use_id":"tu-a","agent_id":"ag1","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}}' \
        '{"type":"assistant","parent_tool_use_id":"tu-a","agent_id":"ag1","uuid":"c2","message":{"id":"cm","content":[{"type":"tool_use","id":"ct","name":"Read","input":{}}]}}' \
        '{"type":"user","parent_tool_use_id":"tu-a","agent_id":"ag1","uuid":"c3","message":{"content":[{"type":"tool_result","tool_use_id":"ct","content":"body"}]}}' \
        '{"type":"system","subtype":"task_progress","task_id":"ag1","tool_use_id":"tu-a","description":"Reading a","usage":{"total_tokens":10,"tool_uses":1,"duration_ms":5}}' \
        '{"type":"system","subtype":"task_updated","task_id":"ag1","patch":{"status":"completed"}}' \
        '{"type":"assistant","message":{"id":"pm","content":[{"type":"text","text":"parent text"}]}}' "$result" ;;
    # A background sub-agent speaks after the turn's `result`.
    *bgsub*)
      printf '%s\n' "$result"
      sleep 1
      printf '%s\n' '{"type":"assistant","parent_tool_use_id":"tu-b","agent_id":"ag2","uuid":"d1","message":{"id":"dm","content":[{"type":"tool_use","id":"dt","name":"Read","input":{}}]}}' \
        '{"type":"user","parent_tool_use_id":"tu-b","agent_id":"ag2","uuid":"d2","message":{"content":[{"type":"tool_result","tool_use_id":"dt","content":"body"}]}}' \
        '{"type":"system","subtype":"task_progress","task_id":"ag2","tool_use_id":"tu-b","description":"Reading","usage":{"total_tokens":1,"tool_uses":1,"duration_ms":1}}' \
        '{"type":"system","subtype":"task_progress","task_id":"ag2","tool_use_id":"tu-b","description":"Reading again","usage":{"total_tokens":2,"tool_uses":2,"duration_ms":2}}' ;;
    # The kept `task` is pushed out of the memory, then the agent goes on.
    *evicttask*)
      printf '%s\n' '{"type":"system","subtype":"task_started","task_id":"ag3","tool_use_id":"tu-c","description":"long job","subagent_type":"general-purpose","is_backgrounded":true,"spawn_depth":1,"task_type":"local_agent"}'
      big=$(head -c 1000000 /dev/zero | tr '\0' a)
      for i in 1 2 3 4 5; do
        printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"ev$i\",\"content\":[{\"type\":\"text\",\"text\":\"$big\"}]}}"
      done
      printf '%s\n' '{"type":"system","subtype":"task_progress","task_id":"ag3","tool_use_id":"tu-c","description":"Still going","usage":{"total_tokens":9,"tool_uses":4,"duration_ms":7}}' "$result" ;;
    *huge*)
      huge=$(head -c 5000000 /dev/zero | tr '\0' a)
      printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"huge\",\"content\":[{\"type\":\"text\",\"text\":\"$huge\"}]}}" "$result" ;;
    *big*)
      big=$(head -c 1000000 /dev/zero | tr '\0' a)
      for i in 1 2 3; do
        printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"big$i\",\"content\":[{\"type\":\"text\",\"text\":\"$big\"}]}}"
      done
      printf '%s\n' "$result" ;;
    *)
      printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"rep"}}}' \
        '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"reply **ok**"},{"type":"tool_use","id":"tu-0","name":"Read","input":{"file_path":"a.txt"}}]}}' \
        '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-0","content":"file body"}]}}' \
        "$result" ;;
  esac
done
"##;

/// The fake `claude` of the slash commands (docs/design.md §73). A launch
/// with `--settings` (the throwaway that is asked for the commands) adds a
/// line to `launches`; its argv and cwd are recorded. It answers `initialize`
/// after two seconds (so that callers can pile up), and tells new commands
/// (`commands_changed`) when a message says `changecmds`.
const COMMANDS_CLAUDE: &str = r##"
D='@D@'
case "$*" in *--settings*) echo x >> "$D/launches" ;; esac
echo $$ > "$D/pid"
{ echo "cwd=$(pwd -P)"; printf '%s\n' "$@"; } > "$D/argv.$$" && mv "$D/argv.$$" "$D/argv"
printf '%s\n' '{"type":"system","subtype":"init","session_id":"fake-session","model":"fake-model","permissionMode":"default","cwd":"/x"}'
while IFS= read -r line; do
  case "$line" in
    *'"subtype":"initialize"'*)
      # A conversation's process (no `--settings`) is written one too: it is not asked for the commands.
      case "$*" in *--settings*) ;; *) continue ;; esac
      sleep 2
      printf '%s\n' '{"type":"control_response","response":{"subtype":"success","request_id":"serpiff-commands","response":{"commands":[{"name":"code-review","description":"Review (user)","argumentHint":"[level]","aliases":["review"],"builtin":true},{"name":"__internal","description":"x"},{"name":"docx","description":"Word"}]}}}' ;;
    *changecmds*)
      printf '%s\n' '{"type":"system","subtype":"commands_changed","commands":[{"name":"fresh","description":"New","argumentHint":""}]}' \
        '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.5,"result":"ok"}' ;;
    *)
      printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.5,"result":"ok"}' ;;
  esac
done
"##;

/// Never answers `initialize` (and does not read it), nor ends; it has a child
/// (`child`).
const MUTE_COMMANDS_CLAUDE: &str = r##"
D='@D@'
echo x >> "$D/launches"
echo $$ > "$D/pid"
sleep 301 &
echo $! > "$D/child"
sleep 300
"##;

/// Answers `initialize` at once, then does not end when stdin is closed (only
/// a kill ends it); it has a child (`child`).
const STUBBORN_COMMANDS_CLAUDE: &str = r##"
D='@D@'
echo x >> "$D/launches"
echo $$ > "$D/pid"
sleep 301 &
echo $! > "$D/child"
while IFS= read -r line; do
  printf '%s\n' '{"type":"control_response","response":{"subtype":"success","request_id":"serpiff-commands","response":{"commands":[{"name":"one","description":"d"}]}}}'
done
sleep 300
"##;

/// Holds the answers to `set_model` / `set_mode` / `set_effort` (a model with `fail` in it, the mode
/// `dontAsk` or the effort `max` is answered with an error) until a message with `release`
/// arrives, then gives them in the order they were asked.
const HOLDING_CLAUDE: &str = r##"
printf '%s\n' '{"type":"system","subtype":"init","session_id":"h","model":"m0","permissionMode":"default","cwd":"/x"}'
held=""
while IFS= read -r line; do
  # Not a request of the test (written after the first `init`).
  case "$line" in *'"subtype":"initialize"'*) continue ;; esac
  printf '%s\n' "$line" >> '@D@/stdin'
  case "$line" in
    *'"subtype":"set_'*|*'"subtype":"apply_flag_settings"'*)
      id=$(printf '%s' "$line" | sed 's/.*"request_id":"\([^"]*\)".*/\1/')
      case "$line" in *fail*|*dontAsk*|*'"effortLevel":"max"'*) kind=error ;; *) kind=success ;; esac
      mode=$(printf '%s' "$line" | sed -n 's/.*"mode":"\([^"]*\)".*/\1/p')
      held="$held $id:$kind:$mode" ;;
    *release*)
      for h in $held; do
        id=${h%%:*}; rest=${h#*:}; kind=${rest%%:*}; mode=${rest#*:}
        # Like the real one: an accepted mode change is also a status.
        if [ "$kind" = success ] && [ -n "$mode" ]; then
          printf '%s\n' "{\"type\":\"system\",\"subtype\":\"status\",\"permissionMode\":\"$mode\"}"
        fi
        printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"$kind\",\"request_id\":\"$id\",\"error\":\"refused\"}}"
      done
      held=""
      printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.1,"result":"ok"}' ;;
  esac
done
"##;

/// Ignores the end of its stdin (and sleeps), so only a kill stops it.
const STUBBORN_CLAUDE: &str = r##"
echo $$ > '@D@/pid'
sleep 300 &
echo $! > '@D@/child'
printf '%s\n' '{"type":"system","subtype":"init","session_id":"stubborn","model":"m","permissionMode":"default","cwd":"/x"}'
while :; do sleep 1; done
"##;

/// Records each start (`starts`) and its pid (`pid`). `authfail` fails the turn
/// with an account error and then ignores the end of stdin (so the stop takes
/// the whole grace period); `dieapi` says an API error and ends without a
/// `result`.
const ACCOUNT_ERROR_CLAUDE: &str = r##"
echo $$ > '@D@/pid'
echo $$ >> '@D@/starts'
printf '%s\n' '{"type":"system","subtype":"init","session_id":"slow-acct","model":"m","permissionMode":"default","cwd":"/x"}'
API='{"type":"assistant","error":"authentication_failed","is_api_error_message":true,"message":{"content":[{"type":"text","text":"Not logged in"}]}}'
OK='{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.1,"result":"ok"}'
while IFS= read -r line; do
  # Not a message: written after the first `init` (docs/design.md §47 "エフォート").
  case "$line" in *'"subtype":"initialize"'*) continue ;; esac
  case "$line" in
    *authfail*)
      printf '%s\n' "$API" '{"type":"result","subtype":"success","is_error":true,"result":"Not logged in"}'
      sleep 30 ;;
    *dieapi*) printf '%s\n' "$API"; exit 0 ;;
    *) printf '%s\n' "$OK" ;;
  esac
done
"##;

/// Like the real `claude`: no `init` until the first message arrives.
const LATE_INIT_CLAUDE: &str = r##"
echo $$ > '@D@/pid'
IFS= read -r line
printf '%s\n' '{"type":"system","subtype":"init","session_id":"late","model":"m","permissionMode":"default","cwd":"/x"}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.1,"result":"ok"}'
while IFS= read -r line; do :; done
"##;

/// Ends (with a reason on stderr) once it is given the first message, before
/// any `init`.
const EXIT_BEFORE_INIT_CLAUDE: &str = r##"
IFS= read -r line
echo "claude: not logged in" >&2
exit 3
"##;

/// Says `init` two seconds after the first message arrives.
const SLOW_INIT_CLAUDE: &str = r##"
echo $$ > '@D@/pid'
IFS= read -r line
sleep 2
printf '%s\n' '{"type":"system","subtype":"init","session_id":"slow","model":"m","permissionMode":"default","cwd":"/x"}'
while IFS= read -r line; do :; done
"##;

/// Reads its messages and never says `init`.
const SILENT_CLAUDE: &str = r##"
echo $$ > '@D@/pid'
while IFS= read -r line; do :; done
"##;

/// Says `init`, then records the length of each stdin line in `lengths` and
/// answers it with a result. It reads with `awk`: `/bin/sh`'s `read` reads a
/// pipe a byte at a time, so a line of 18 MB takes seconds (past the
/// `TIMEOUT` under load), while `awk` reads in blocks (Issue #1295).
const LARGE_LINE_CLAUDE: &str = r##"
exec awk '
BEGIN {
  print "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"fake-session\",\"model\":\"fake-model\",\"permissionMode\":\"default\",\"cwd\":\"/x\"}"
  fflush()
}
/"subtype":"initialize"/ { next }
{
  print length($0) >> "@D@/lengths"
  close("@D@/lengths")
  print "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"duration_ms\":1,\"total_cost_usd\":0.5,\"result\":\"ok\"}"
  fflush()
}
'
"##;

fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\n{}\n",
            body.replace("@D@", &dir.display().to_string())
        ),
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// The bare-word `case` patterns (`*word*)`, also in `*a*|*b*)`, quotes
/// stripped) of every fake `claude` script in this file must contain a
/// character outside `[0-9a-f-]`: a user message line carries a random uuid,
/// which an all-hex word like `deaf` can match by chance (Issue #1259).
/// JSON fragments (with a `"`) and the default `*)` are skipped.
#[test]
fn case_patterns_cannot_match_a_uuid() {
    let source = include_str!("claude_chat.rs");
    let mut found: Vec<(String, String)> = Vec::new();
    let mut rest = source;
    while let Some(at) = rest.find("const ") {
        rest = &rest[at + "const ".len()..];
        let name = rest.split(':').next().unwrap_or("").trim().to_string();
        let header_end = rest.find('\n').unwrap_or(rest.len());
        if !rest[..header_end].contains(": &str = r##\"") {
            continue;
        }
        let body_start = rest.find("r##\"").unwrap() + 4;
        let Some(len) = rest[body_start..].find("\"##") else {
            continue;
        };
        let script = &rest[body_start..body_start + len];
        for token in script.split_whitespace() {
            let token = token.strip_suffix(')').unwrap_or(token);
            for part in token.split('|') {
                let Some(word) = part.strip_prefix('*').and_then(|w| w.strip_suffix('*')) else {
                    continue;
                };
                let word = word.replace('\'', "");
                if word.is_empty()
                    || !word
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
                {
                    continue;
                }
                found.push((name.clone(), word));
            }
        }
        rest = &rest[body_start + len..];
    }
    for (name, word) in &found {
        assert!(
            word.chars()
                .any(|c| !matches!(c, '0'..='9' | 'a'..='f' | '-')),
            "pattern `*{word}*` in {name} is all hex characters, so it can match the random uuid of a user message line (#1259); use a word with a letter g-z"
        );
    }
    for expected in ["nolisten", "ratelim", "dontAsk", "diesoon"] {
        assert!(
            found.iter().any(|(_, w)| w == expected),
            "`{expected}` not extracted: {found:?}"
        );
    }
    assert!(
        found.iter().any(|(n, _)| n == "RESUMABLE_CLAUDE"),
        "the scan did not reach RESUMABLE_CLAUDE: {found:?}"
    );
    assert!(
        found.len() >= 20,
        "only {} patterns extracted: {found:?}",
        found.len()
    );
}

// == Server =================================================================

fn config(worktrees: &Path, command: &str) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees.to_path_buf(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees.join("lfs-cache"),
        cargo_target_root: worktrees.join("cargo-target"),
        kotlin_lsp_root: worktrees.join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees.join("swiftpm-scratch"),
        jdtls_data_root: worktrees.join("jdtls"),
        roslyn_artifacts_root: worktrees.join("csharp"),
        clangd_data_root: worktrees.join("cpp"),
        xcode_data_root: worktrees.join("xcode"),
        lsp_orphans_root: worktrees.join("lsp-orphans"),
        setup_logs_root: worktrees.join("setup-logs"),
        storybook_root: worktrees.join("storybook"),
        bot_avatars_root: worktrees.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: SuggestionsConfig {
            command: command.to_string(),
            ..Default::default()
        },
    }
}

struct Server {
    port: u16,
    hub: Arc<ClaudeChatHub>,
    router: Router,
    shutdown: CancellationToken,
    session_id: i64,
    service: Arc<SessionService>,
    worktree: PathBuf,
    /// The bots' root: a temporary folder (docs/design.md §76), so no test writes under the real home.
    bots: PathBuf,
    /// The standalone chats' root: a temporary folder too (docs/design.md §104).
    chats: PathBuf,
    /// The fake `claude`'s recordings.
    scripts: TempDir,
    /// The home the hub reads Claude Code's files from.
    home: TempDir,
    /// Kept for the server's life; tests add to it ([`Server::keep`]).
    _dirs: Mutex<Vec<TempDir>>,
}

async fn serve(token: Option<&str>) -> Server {
    serve_with(token, FAKE_CLAUDE, Duration::from_secs(5)).await
}

async fn serve_with(token: Option<&str>, script: &str, grace: Duration) -> Server {
    let scripts = TempDir::new().unwrap();
    let command = write_script(scripts.path(), "claude", script);
    serve_command(token, command.to_str().unwrap(), grace, scripts).await
}

async fn serve_command(
    token: Option<&str>,
    command: &str,
    grace: Duration,
    scripts: TempDir,
) -> Server {
    serve_command_in(token, command, grace, scripts, None).await
}

/// `serve_command` with the managed worktrees under `<tmp>/<deep>/` when
/// `deep` is given (a long name makes the worktree's path long).
async fn serve_command_in(
    token: Option<&str>,
    command: &str,
    grace: Duration,
    scripts: TempDir,
    deep: Option<&str>,
) -> Server {
    serve_command_full(token, command, grace, scripts, deep, None, None, None).await
}

/// `serve_command_in` with a `rewind_files` timeout of the hub's own when
/// `rewind_timeout` is given.
#[allow(clippy::too_many_arguments)]
async fn serve_command_full(
    token: Option<&str>,
    command: &str,
    grace: Duration,
    scripts: TempDir,
    deep: Option<&str>,
    rewind_timeout: Option<Duration>,
    init_timeout: Option<Duration>,
    commands: Option<(Duration, Duration)>,
) -> Server {
    let (repo_dir, _repo) = init_repo();
    write_file(repo_dir.path(), "a.txt", "hello\n");
    commit_all(repo_dir.path(), "init");
    run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(repo_dir.path(), "a.txt", "hello changed\n");
    commit_all(repo_dir.path(), "feature work");
    run(repo_dir.path(), &["checkout", "-q", "main"]);

    let worktrees = TempDir::new().unwrap();
    let worktree_root = deep.map_or_else(
        || worktrees.path().to_path_buf(),
        |name| worktrees.path().join(name),
    );
    std::fs::create_dir_all(&worktree_root).unwrap();
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        config(&worktree_root, command),
    ));
    let repo_id = service
        .store()
        .insert_repo(&NewRepo {
            path: repo_dir.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let session = service
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .unwrap();
    // Every server of these tests keeps its bots in a temporary folder, and opens no window.
    let bots = TempDir::new().unwrap();
    // Resolved, as the hub resolves it (a link on the way is common: /var is one on macOS).
    let bots_path = bots.path().canonicalize().unwrap();
    service.set_bots_root(bots_path.clone());
    let chats = TempDir::new().unwrap();
    let chats_path = chats.path().canonicalize().unwrap();
    service.set_chats_root(chats_path.clone());
    service.set_folder_opener("true".to_string());
    let for_assign = Arc::clone(&service);
    let id = session.id;
    tokio::task::spawn_blocking(move || for_assign.assign_managed_worktree(id))
        .await
        .unwrap()
        .unwrap();
    let session = service.store().get_session(session.id).unwrap().unwrap();

    let home = TempDir::new().unwrap();
    let mut hub = ClaudeChatHub::with_options(Some(home.path().to_path_buf()), grace);
    if let Some(timeout) = rewind_timeout {
        hub = hub.with_rewind_timeout(timeout);
    }
    if let Some(timeout) = init_timeout {
        hub = hub.with_init_timeout(timeout);
    }
    if let Some((ttl, timeout)) = commands {
        hub = hub.with_commands_options(ttl, timeout);
    }
    let hub = Arc::new(hub);
    let (router, _events, shutdown, ..) = serpiff_server::app_with_claude_chat(
        Arc::clone(&service),
        token.map(str::to_string),
        Arc::clone(&hub),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = router.clone();
    let stop = shutdown.clone();
    tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(stop.cancelled_owned())
            .await
            .unwrap();
    });
    Server {
        port,
        hub,
        router,
        shutdown,
        session_id: session.id.0,
        service,
        worktree: session.worktree_path,
        bots: bots_path,
        chats: chats_path,
        scripts,
        home,
        _dirs: Mutex::new(vec![repo_dir, worktrees, bots, chats]),
    }
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

impl Server {
    async fn connect_with(
        &self,
        token: Option<&str>,
        host: Option<&str>,
        origin: Option<&str>,
    ) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
        let query = token.map(|t| format!("?token={t}")).unwrap_or_default();
        let url = format!(
            "ws://127.0.0.1:{}/api/sessions/{}/claude{query}",
            self.port, self.session_id
        );
        let mut request = url.into_client_request().unwrap();
        if let Some(host) = host {
            request.headers_mut().insert("Host", host.parse().unwrap());
        }
        if let Some(origin) = origin {
            request
                .headers_mut()
                .insert("Origin", origin.parse().unwrap());
        }
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(ws, _)| ws)
    }

    /// A connection the user asked for (`open=1`, a click).
    async fn connect_open(&self) -> Ws {
        let url = format!(
            "ws://127.0.0.1:{}/api/sessions/{}/claude?token=tok&open=1",
            self.port, self.session_id
        );
        let mut request = url.into_client_request().unwrap();
        request.headers_mut().insert(
            "Origin",
            format!("http://127.0.0.1:{}", self.port).parse().unwrap(),
        );
        tokio_tungstenite::connect_async(request)
            .await
            .expect("connect")
            .0
    }

    async fn connect(&self) -> Ws {
        let origin = format!("http://127.0.0.1:{}", self.port);
        self.connect_with(Some("tok"), None, Some(&origin))
            .await
            .expect("connect")
    }

    async fn refused(&self, token: Option<&str>) -> (u16, Value) {
        let origin = format!("http://127.0.0.1:{}", self.port);
        match self.connect_with(token, None, Some(&origin)).await {
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                let body = response
                    .body()
                    .as_deref()
                    .map(|b| serde_json::from_slice(b).unwrap_or_default())
                    .unwrap_or_default();
                (response.status().as_u16(), body)
            }
            other => panic!("expected an HTTP refusal, got {:?}", other.map(|_| ())),
        }
    }

    /// `method uri` through the router, with the token when `token`.
    async fn http(&self, method: &str, uri: &str, token: bool) -> (u16, Value) {
        let mut request = Request::builder().method(method).uri(uri);
        if token {
            request = request.header("x-serpiff-token", "tok");
        }
        let response = self
            .router
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    /// `POST uri` with a JSON `body` (and the token when `token`).
    async fn post(&self, uri: &str, body: Value, token: bool) -> (u16, Value) {
        let mut request = Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json");
        if token {
            request = request.header("x-serpiff-token", "tok");
        }
        let response = self
            .router
            .clone()
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    /// `POST /api/sessions/{id}/claude/start` for the session (made a Develop
    /// session first when `develop`).
    async fn api_start(&self, body: Value) -> (u16, Value) {
        let uri = format!("/api/sessions/{}/claude/start", self.session_id);
        self.post(&uri, body, true).await
    }

    fn make_develop(&self) {
        self.service
            .store()
            .set_session_develop(self.sid(), true)
            .unwrap();
    }

    async fn develop_claude(&self) -> Value {
        let (code, body) = self.http("GET", "/api/develop/status", true).await;
        assert_eq!(code, 200);
        body[0]["claude"].clone()
    }

    fn recorded(&self, name: &str) -> String {
        std::fs::read_to_string(self.scripts.path().join(name)).unwrap_or_default()
    }

    fn pid(&self) -> u32 {
        self.recorded("pid")
            .trim()
            .parse()
            .expect("the fake claude's pid")
    }

    fn child(&self) -> u32 {
        self.recorded("child")
            .trim()
            .parse()
            .expect("the child's pid")
    }

    fn sid(&self) -> SessionId {
        SessionId(self.session_id)
    }

    /// The session's default chat (made if it has none), the one a
    /// connection without `chat` gets.
    fn chat(&self) -> ChatId {
        self.service
            .store()
            .default_claude_chat(self.sid())
            .unwrap()
            .id
    }

    /// Writes a transcript of the session's worktree whose entries are
    /// `(type, uuid, parentUuid, text)` (docs/design.md §61).
    fn write_chain(&self, id: &str, entries: &[(&str, &str, Option<&str>, &str)]) {
        self.write_chain_in(&self.worktree, id, entries);
    }

    /// [`write_chain`](Self::write_chain) for the directory `cwd` (a bot's folder).
    fn write_chain_in(&self, cwd: &Path, id: &str, entries: &[(&str, &str, Option<&str>, &str)]) {
        let cwd = cwd.canonicalize().unwrap();
        let dir = serpiff_core::claude_chat::transcript::transcript_dir(self.home.path(), &cwd);
        std::fs::create_dir_all(&dir).unwrap();
        let body: String = entries
            .iter()
            .map(|(kind, uuid, parent, text)| {
                let message = if *kind == "user" {
                    json!({"role":"user","content":text})
                } else {
                    json!({"id":format!("m-{uuid}"),"content":[{"type":"text","text":text}]})
                };
                json!({"type":kind,"uuid":uuid,"parentUuid":parent,"cwd":cwd,"message":message})
                    .to_string()
                    + "\n"
            })
            .collect();
        std::fs::write(dir.join(format!("{id}.jsonl")), body).unwrap();
    }

    /// A transcript of `id` made of these lines (each gets the worktree as `cwd`).
    fn write_transcript_lines(&self, id: &str, lines: &[Value]) {
        let cwd = self.worktree.canonicalize().unwrap();
        let dir = serpiff_core::claude_chat::transcript::transcript_dir(self.home.path(), &cwd);
        std::fs::create_dir_all(&dir).unwrap();
        let body: String = lines
            .iter()
            .map(|l| {
                let mut l = l.clone();
                l["cwd"] = json!(cwd);
                l.to_string() + "\n"
            })
            .collect();
        std::fs::write(dir.join(format!("{id}.jsonl")), body).unwrap();
    }

    /// Writes a transcript of the session's worktree under the fake home.
    fn write_transcript(&self, id: &str, prompt: &str) {
        let cwd = self.worktree.canonicalize().unwrap();
        let dir = serpiff_core::claude_chat::transcript::transcript_dir(self.home.path(), &cwd);
        std::fs::create_dir_all(&dir).unwrap();
        let lines = [
            json!({"type":"user","cwd":cwd,"message":{"role":"user","content":prompt}}),
            json!({"type":"assistant","cwd":cwd,"message":{"id":"h1","content":[{"type":"text","text":"earlier answer"}]}}),
        ];
        let body: String = lines.iter().map(|l| l.to_string() + "\n").collect();
        std::fs::write(dir.join(format!("{id}.jsonl")), body).unwrap();
    }
}

async fn send(ws: &mut Ws, message: Value) {
    ws.send(Message::Text(message.to_string().into()))
        .await
        .unwrap();
}

async fn start(ws: &mut Ws) {
    send(ws, json!({"type":"start","model":"opus","mode":"default"})).await;
}

/// The next text frame as JSON.
async fn next_event(ws: &mut Ws) -> Value {
    tokio::time::timeout(TIMEOUT, async {
        loop {
            match ws.next().await.expect("socket open").expect("frame") {
                Message::Text(text) => return serde_json::from_str(&text).unwrap(),
                Message::Close(frame) => panic!("closed: {frame:?}"),
                _ => {}
            }
        }
    })
    .await
    .expect("timed out waiting for an event")
}

/// Reads events up to and including the first that `done` accepts.
async fn read_until(ws: &mut Ws, done: impl Fn(&Value) -> bool) -> Vec<Value> {
    let mut seen = Vec::new();
    loop {
        let event = next_event(ws).await;
        let stop = done(&event);
        seen.push(event);
        if stop {
            return seen;
        }
    }
}

fn is(kind: &'static str) -> impl Fn(&Value) -> bool {
    move |e| e["type"] == kind
}

/// The next close frame's code, skipping other frames.
async fn close_code(ws: &mut Ws) -> Option<u16> {
    tokio::time::timeout(TIMEOUT, async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(frame))) => return frame.map(|f| u16::from(f.code)),
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return None,
            }
        }
    })
    .await
    .expect("timed out waiting for a close")
}

/// The close frame the server ends the connection with. Anything else ending it (no frame, an
/// error) fails the test instead of waiting on.
async fn next_close(ws: &mut Ws) -> tokio_tungstenite::tungstenite::protocol::CloseFrame {
    tokio::time::timeout(TIMEOUT, async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(Some(frame)))) => return frame,
                Some(Ok(Message::Close(None))) => panic!("closed without a frame"),
                Some(Ok(_)) => {}
                Some(Err(e)) => panic!("the connection failed: {e}"),
                None => panic!("the connection ended without a close frame"),
            }
        }
    })
    .await
    .expect("closed")
}

fn process_alive(pid: u32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc_kill(pid as i32, 0) == 0 }
}

unsafe extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}

async fn wait_until_dead(pid: u32) {
    tokio::time::timeout(TIMEOUT, async {
        while process_alive(pid) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("process {pid} is still alive"));
}

async fn wait_for(what: &str, cond: impl Fn() -> bool) {
    tokio::time::timeout(TIMEOUT, async {
        while !cond() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
}

// == Tests ==================================================================

#[tokio::test]
async fn start_and_send_reach_the_fake_claude_and_its_answer_comes_back() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    // A fresh chat: nothing kept, no process.
    let first = next_event(&mut ws).await;
    assert_eq!(first["type"], "replayed");
    assert_eq!(first["running"], false);

    start(&mut ws).await;
    let init = read_until(&mut ws, is("init")).await.pop().unwrap();
    assert_eq!(init["session_id"], "fake-session");
    assert_eq!(init["model"], "fake-model");

    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    let events = read_until(&mut ws, is("result")).await;
    let types: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(
        types,
        ["user", "partial", "assistant", "tool_result", "result"]
    );
    assert_eq!(events[0]["text"], "hello");
    assert_eq!(events[1]["text"], "rep");
    let blocks = events[2]["content"].as_array().unwrap();
    assert_eq!(blocks[0]["markdown"], "reply **ok**");
    assert!(
        blocks[0]["html"]
            .as_str()
            .unwrap()
            .contains("<strong>ok</strong>")
    );
    assert_eq!(blocks[1]["type"], "tool_use");
    assert_eq!(blocks[1]["name"], "Read");
    assert_eq!(events[3]["content"], "file body");
    assert_eq!(events[4]["duration_ms"], 1234);
    assert_eq!(events[4]["cost_usd"], 0.5);
    assert_eq!(events[4]["is_error"], false);

    // The launch: the worktree as cwd, the design's arguments, and the user's
    // message as a stream-json line on stdin.
    let argv = server.recorded("argv");
    let cwd = server.worktree.canonicalize().unwrap();
    assert!(
        argv.starts_with(&format!("cwd={}\n", cwd.display())),
        "{argv}"
    );
    for flag in [
        "-p",
        "--input-format\nstream-json",
        "--output-format\nstream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool\nstdio",
        "--model\nopus",
        "--permission-mode\ndefault",
    ] {
        assert!(argv.contains(flag), "{flag} missing in {argv}");
    }
    for isolation in [
        "--tools",
        "--setting-sources",
        "--strict-mcp-config",
        "--resume",
    ] {
        assert!(!argv.contains(isolation), "{isolation} in {argv}");
    }
    let stdin: Value =
        serde_json::from_str(server.recorded("stdin").lines().next().unwrap()).unwrap();
    assert_eq!(stdin["message"]["content"], "hello");
    // The message has a uuid, the same on stdin and in the event (§61), and
    // `claude` records file checkpoints.
    let uuid = events[0]["uuid"].as_str().unwrap();
    assert_eq!(uuid.len(), 36);
    assert_eq!(stdin["uuid"], uuid);
    // `CLAUDE_CODE_ARTIFACT` is 1 unless the test's own environment has it
    // (then it is inherited as is, §47). Run from serpiff's own chat, the
    // test's environment has it, so only the inherited side is seen here; the
    // unset side is `artifact_env`'s unit test.
    let artifact = match std::env::var_os("CLAUDE_CODE_ARTIFACT") {
        Some(v) => v.to_string_lossy().into_owned(),
        None => "1".to_string(),
    };
    assert_eq!(
        server.recorded("env").trim(),
        format!("ckpt=1 artifact={artifact}")
    );
    server.hub.stop_session(server.sid()).await;
}

/// A base64 of `bytes` zero bytes.
fn zeros_base64(bytes: usize) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(vec![0u8; bytes])
}

#[tokio::test]
async fn a_bad_attachment_is_refused_and_nothing_reaches_claude() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;

    send(
        &mut ws,
        json!({"type":"send","text":"look","attachments":[
            {"name":"a.zip","media_type":"application/zip","data":zeros_base64(16)}]}),
    )
    .await;
    let error = next_event(&mut ws).await;
    assert_eq!(error["type"], "error");
    assert_eq!(error["status"], 400);
    assert_eq!(error["code"], "attachment_invalid");

    // The chat goes on: the next message is the first thing claude gets, and
    // the first `user` event is its.
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    let events = read_until(&mut ws, is("result")).await;
    assert_eq!(events[0]["type"], "user");
    assert_eq!(events[0]["text"], "hello");
    let stdin = server.recorded("stdin");
    assert_eq!(stdin.lines().count(), 1, "{stdin}");
    server.hub.stop_session(server.sid()).await;
}

/// A user's message is shown as a Claude one is (docs/design.md §47): the same sanitizer, the
/// same link rules, a line break inside a paragraph as `<br>`.
#[tokio::test]
async fn a_user_message_comes_with_its_markdown_as_html() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;

    let text =
        "**bold** <script>x</script>\nhttps://example.com mailto:a@b.com https://a.com\\evil.com";
    send(&mut ws, json!({"type":"send","text":text})).await;
    let events = read_until(&mut ws, is("result")).await;
    assert_eq!(events[0]["type"], "user");
    assert_eq!(events[0]["text"], text);
    let html = events[0]["html"].as_str().unwrap();
    assert!(html.contains("<strong>bold</strong>"), "{html}");
    assert!(!html.contains("<script>"), "{html}");
    assert!(html.contains("&lt;script&gt;"), "{html}");
    assert!(html.contains("<br>"), "{html}");
    assert!(html.contains("<a href=\"https://example.com\""), "{html}");
    assert!(!html.contains("href=\"mailto:"), "{html}");
    assert!(!html.contains("href=\"https://a.com\\"), "{html}");
    // The time it was sent: UTC, ISO 8601 with milliseconds (docs/design.md §47).
    let at = events[0]["at"].as_str().expect("at");
    assert!(
        at.len() == 24 && at.ends_with('Z') && at.as_bytes()[10] == b'T',
        "{at}"
    );

    // A reconnect is told the same message with the same html and time.
    drop(ws);
    let mut ws = server.connect().await;
    let replay = read_until(&mut ws, is("replayed")).await;
    let again = replay.iter().find(|e| e["type"] == "user").expect("user");
    assert_eq!(again["text"], text);
    assert_eq!(again["html"], events[0]["html"]);
    assert_eq!(again["at"], events[0]["at"]);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_valid_attachment_reaches_claude_as_blocks_and_the_event_has_no_contents() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;

    let png = zeros_base64(8);
    send(
        &mut ws,
        json!({"type":"send","text":"  ","attachments":[
            {"name":"a.png","media_type":"image/png","data":png,"thumbnail":"data:image/jpeg;base64,AAAA"},
            {"name":"n.txt","media_type":"text/plain","data":"aGk="}]}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    assert_eq!(events[0]["type"], "user");
    assert_eq!(events[0]["text"], "");
    assert_eq!(events[0]["html"], "");
    assert_eq!(
        events[0]["attachments"],
        json!([
            {"name":"a.png","kind":"image","size":8,"thumbnail":"data:image/jpeg;base64,AAAA"},
            {"name":"n.txt","kind":"text","size":2,"thumbnail":null}
        ])
    );
    let stdin: Value =
        serde_json::from_str(server.recorded("stdin").lines().next().unwrap()).unwrap();
    assert_eq!(
        stdin["message"]["content"],
        json!([
            {"type":"image","source":{"type":"base64","media_type":"image/png","data":png}},
            {"type":"document","source":{"type":"text","media_type":"text/plain","data":"hi"},"title":"n.txt"}
        ])
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_send_over_16_mib_is_not_cut() {
    let server = serve_with(Some("tok"), LARGE_LINE_CLAUDE, Duration::from_secs(5)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;

    // 13 MiB decoded is about 17.3 MB of base64.
    let data = zeros_base64(13 * 1024 * 1024);
    assert!(data.len() > 16 * 1024 * 1024);
    let data_len = data.len();
    send(
        &mut ws,
        json!({"type":"send","text":"look","attachments":[
            {"name":"large.pdf","media_type":"application/pdf","data":data}]}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    assert_eq!(events[0]["type"], "user");
    assert_eq!(events[0]["attachments"][0]["kind"], "pdf");
    assert_eq!(events[0]["attachments"][0]["size"], 13 * 1024 * 1024);
    let lengths = server.recorded("lengths");
    let lengths: Vec<usize> = lengths.lines().map(|l| l.trim().parse().unwrap()).collect();
    assert_eq!(lengths.len(), 1, "one line expected: {lengths:?}");
    assert!(lengths[0] > data_len, "line cut: {lengths:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_permission_request_is_answered_through_the_socket() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    let request = read_until(&mut ws, is("permission_request"))
        .await
        .pop()
        .unwrap();
    assert_eq!(request["request_id"], "req-1");
    assert_eq!(request["tool_name"], "Bash");
    assert_eq!(request["input"], json!({"command":"ls"}));
    assert_eq!(request["always_mode"], "acceptEdits");
    assert!(request.get("suggestions").is_none());

    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"always":true}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    assert!(events.iter().any(|e| e["type"] == "assistant"));
    let answer: Value =
        serde_json::from_str(server.recorded("stdin").lines().nth(1).unwrap()).unwrap();
    assert_eq!(answer["type"], "control_response");
    assert_eq!(answer["response"]["request_id"], "req-1");
    assert_eq!(answer["response"]["response"]["behavior"], "allow");
    assert_eq!(
        answer["response"]["response"]["updatedInput"],
        json!({"command":"ls"})
    );
    assert_eq!(
        answer["response"]["response"]["updatedPermissions"][0]["mode"],
        "acceptEdits"
    );

    // Deny: no always, and an answer to an unknown id is dropped.
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"nope","allow":true}),
    )
    .await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":false,"always":true}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    // Only the answer to the known id is told.
    let answered: Vec<&Value> = events
        .iter()
        .filter(|e| e["type"] == "permission_answered")
        .collect();
    assert_eq!(answered.len(), 1);
    assert_eq!(answered[0]["request_id"], "req-1");
    assert_eq!(answered[0]["answer"], "denied");
    let log = server.recorded("stdin");
    let deny: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(deny["response"]["response"]["behavior"], "deny");
    assert!(
        deny["response"]["response"]
            .get("updatedPermissions")
            .is_none()
    );
    assert_eq!(
        log.lines()
            .filter(|l| l.contains("control_response"))
            .count(),
        2
    );

    // A second answer to an answered id is dropped: still one per request.
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true}),
    )
    .await;
    // Messages of a connection are handled in order: once this one is
    // refused, the answer before it has been handled.
    send(&mut ws, json!({"type":"set_model","model":"-bogus"})).await;
    let events = read_until(&mut ws, is("error")).await;
    assert!(!events.iter().any(is("permission_answered")));
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(
        events
            .iter()
            .filter(|e| is("permission_answered")(e))
            .count(),
        2
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn interrupt_ends_the_turn_and_the_chat_goes_on_and_busy_follows() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    assert!(server.hub.busy(server.sid()), "answering counts as in use");

    send(&mut ws, json!({"type":"interrupt"})).await;
    let result = read_until(&mut ws, is("result")).await.pop().unwrap();
    assert_eq!(result["is_error"], true);
    assert_eq!(result["subtype"], "error_during_execution");
    wait_for("the turn to end", || !server.hub.busy(server.sid())).await;

    // The process lives on and answers the next message.
    send(&mut ws, json!({"type":"send","text":"again"})).await;
    read_until(&mut ws, is("assistant")).await;
    read_until(&mut ws, is("result")).await;
    assert!(process_alive(server.pid()));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn set_model_and_mode_are_written_and_remembered() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"set_model","model":"sonnet"})).await;
    send(&mut ws, json!({"type":"set_mode","mode":"acceptEdits"})).await;
    // Refused without touching the process.
    send(&mut ws, json!({"type":"set_model","model":"--evil"})).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["status"], 400);
    wait_for("both control requests", || {
        server.recorded("stdin").lines().count() >= 2
    })
    .await;
    let log = server.recorded("stdin");
    assert!(log.contains(r#""model":"sonnet""#) && log.contains(r#""subtype":"set_model""#));
    assert!(log.contains(r#""mode":"acceptEdits""#));
    assert!(!log.contains("--evil"));

    // A reconnect is told the current values.
    drop(ws);
    let mut ws = server.connect().await;
    let replayed = read_until(&mut ws, is("replayed")).await.pop().unwrap();
    assert_eq!(replayed["model"], "sonnet");
    assert_eq!(replayed["permission_mode"], "acceptEdits");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_reconnect_replays_the_events_then_replayed() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    drop(ws);

    let pid = server.pid();
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let types: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    // The init and the whole exchange (partials are not kept).
    assert_eq!(
        types,
        [
            "started",
            "init",
            "user",
            "assistant",
            "tool_result",
            "result",
            "replayed"
        ]
    );
    let replayed = events.last().unwrap();
    assert_eq!(replayed["running"], true);
    assert_eq!(replayed["busy"], false);
    assert_eq!(replayed["session_id"], "fake-session");
    // The same process goes on.
    send(&mut ws, json!({"type":"send","text":"more"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(server.pid(), pid);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn sub_agent_messages_are_sent_but_not_kept_and_their_state_is() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"subagent"})).await;
    let live = read_until(&mut ws, is("result")).await;
    let types: Vec<&str> = live.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(
        types,
        [
            "user",
            "task",
            "agent_prompt",
            "assistant",
            "tool_result",
            "task",
            "task",
            "assistant",
            "result"
        ]
    );
    assert_eq!(live[3]["agent_id"], "ag1");
    assert_eq!(live[3]["uuid"], "c2");
    assert_eq!(live[1]["status"], "running");
    assert_eq!(live[6]["status"], "completed");
    drop(ws);

    // The replay has the parent's messages and the states, not the child's.
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let types: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(
        types,
        [
            "started",
            "init",
            "user",
            "task",
            "assistant",
            "result",
            "replayed"
        ]
    );
    // One `task` of the agent, all the values laid over.
    let task = &events[3];
    assert_eq!(task["agent_id"], "ag1");
    assert_eq!(task["status"], "completed");
    assert_eq!(task["activity"], "Reading a");
    assert_eq!(task["description"], "read a");
    // One `task` of the agent, all the values laid over.
    let task = &events[3];
    assert_eq!(task["agent_id"], "ag1");
    assert_eq!(task["status"], "completed");
    assert_eq!(task["activity"], "Reading a");
    assert_eq!(task["description"], "read a");
    // Nor did it make the chat busy.
    assert_eq!(events.last().unwrap()["busy"], false);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_background_sub_agent_after_the_result_does_not_make_the_chat_busy() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"bgsub"})).await;
    read_until(&mut ws, is("result")).await;
    // Its messages come after the turn ended, then the last of its states.
    let events = read_until(&mut ws, |e| e["activity"] == "Reading again").await;
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "assistant" && e["agent_id"] == "ag2")
    );
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "tool_result" && e["agent_id"] == "ag2")
    );
    assert!(!server.hub.busy(server.sid()));
    assert_eq!(
        server.hub.activity(server.sid(), server.chat()),
        Some(ChatActivity::Idle)
    );

    // The replay keeps one `task` of the agent, with the values laid over.
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let tasks: Vec<&Value> = events.iter().filter(|e| e["type"] == "task").collect();
    assert_eq!(tasks.len(), 1, "{events:?}");
    assert_eq!(tasks[0]["agent_id"], "ag2");
    assert_eq!(tasks[0]["activity"], "Reading again");
    assert_eq!(tasks[0]["tokens"], 2);
    assert_eq!(tasks[0]["tool_use_id"], "tu-b");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_task_pushed_out_of_the_memory_is_still_laid_over_by_the_next_one() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"evicttask"})).await;
    read_until(&mut ws, is("result")).await;
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events[0]["type"], "omitted", "the start was pushed out");
    let tasks: Vec<&Value> = events.iter().filter(|e| e["type"] == "task").collect();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["activity"], "Still going");
    assert_eq!(tasks[0]["description"], "long job");
    assert_eq!(tasks[0]["background"], true);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn agent_history_is_read_from_the_transcript_for_the_asking_connection_only() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;

    // The conversation's transcript (the fake `claude`'s session id) and its sub-agent.
    server.write_transcript("fake-session", "hello");
    let cwd = server.worktree.canonicalize().unwrap();
    let dir = serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd)
        .join("fake-session/subagents");
    std::fs::create_dir_all(&dir).unwrap();
    let body: String = [
        json!({"type":"user","uuid":"c1","parentUuid":null,"isSidechain":true,"message":{"role":"user","content":"read a"}}),
        json!({"type":"assistant","uuid":"c2","parentUuid":"c1","isSidechain":true,"message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"Read","input":{}}]}}),
        json!({"type":"user","uuid":"c3","parentUuid":"c2","isSidechain":true,"message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"body"}]}}),
    ]
    .iter()
    .map(|l| l.to_string() + "\n")
    .collect();
    std::fs::write(dir.join("agent-ag1.jsonl"), body).unwrap();
    std::fs::write(
        dir.join("agent-ag1.meta.json"),
        json!({"agentType":"general-purpose","description":"read a","toolUseId":"tu-a"})
            .to_string(),
    )
    .unwrap();

    send(
        &mut ws,
        json!({"type":"agent_history","tool_use_id":"tu-a"}),
    )
    .await;
    let h = read_until(&mut ws, is("agent_history"))
        .await
        .pop()
        .unwrap();
    assert_eq!(h["agent_id"], "ag1");
    assert_eq!(h["tool_use_id"], "tu-a");
    assert_eq!(h["description"], "read a");
    assert_eq!(h["subagent_type"], "general-purpose");
    let kinds: Vec<&str> = h["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["agent_prompt", "assistant", "tool_result"]);
    assert_eq!(h["events"][2]["uuid"], "c3");

    send(&mut ws, json!({"type":"agent_history","agent_id":"ag1"})).await;
    assert_eq!(read_until(&mut ws, is("agent_history")).await.len(), 1);
    send(
        &mut ws,
        json!({"type":"agent_history","tool_use_id":"nope"}),
    )
    .await;
    let u = read_until(&mut ws, is("agent_history_unavailable"))
        .await
        .pop()
        .unwrap();
    assert_eq!(u["tool_use_id"], "nope");
    send(
        &mut ws,
        json!({"type":"agent_history","agent_id":"../../x"}),
    )
    .await;
    // Not an error (it would leave the web waiting): as unavailable as one with no transcript.
    let u = read_until(&mut ws, is("agent_history_unavailable"))
        .await
        .pop()
        .unwrap();
    assert_eq!(u["agent_id"], "../../x");

    // Not kept: a reconnect does not replay any of it.
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(
        events
            .iter()
            .all(|e| !e["type"].as_str().unwrap().starts_with("agent_history"))
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_pending_permission_is_replayed_and_so_is_its_answer() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    drop(ws);

    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(events.iter().any(is("permission_request")));
    assert_eq!(events.last().unwrap()["busy"], true);
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true}),
    )
    .await;
    // The connection that answered is told the answer too.
    let events = read_until(&mut ws, is("result")).await;
    let answered = events.iter().find(|e| e["type"] == "permission_answered");
    assert_eq!(answered.unwrap()["request_id"], "req-1");
    assert_eq!(answered.unwrap()["answer"], "allowed");
    drop(ws);

    // The replay keeps the request, then its answer, in order.
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let kinds: Vec<&str> = events.iter().filter_map(|e| e["type"].as_str()).collect();
    let request = kinds.iter().position(|k| *k == "permission_request");
    let answer = kinds.iter().position(|k| *k == "permission_answered");
    assert!(request.unwrap() < answer.unwrap());
    let answered = events.iter().find(|e| e["type"] == "permission_answered");
    assert_eq!(answered.unwrap()["answer"], "allowed");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_stop_cancels_the_waiting_card_before_exited_on_the_live_stream() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(&mut ws, json!({"type":"stop"})).await;
    // The stop forgets the conversation, so the replay no longer has these:
    // the order is checked on the live stream.
    let events = read_until(&mut ws, is("exited")).await;
    let kinds: Vec<&str> = events.iter().filter_map(|e| e["type"].as_str()).collect();
    let cancelled = kinds.iter().position(|k| *k == "permission_cancelled");
    let exited = kinds.iter().position(|k| *k == "exited");
    assert!(cancelled.unwrap() < exited.unwrap(), "{kinds:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_denial_and_an_always_allow_are_kept_as_what_they_were() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    // Always allow of a request that offered a mode switch.
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"always":true}),
    )
    .await;
    read_until(&mut ws, is("result")).await;
    // Always allow of one that offered none is a plain allow.
    send(&mut ws, json!({"type":"send","text":"needplain"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"always":true}),
    )
    .await;
    read_until(&mut ws, is("result")).await;
    // A denial stays a denial even when always is set.
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":false,"always":true}),
    )
    .await;
    read_until(&mut ws, is("result")).await;
    drop(ws);

    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let answers: Vec<&Value> = events
        .iter()
        .filter(|e| e["type"] == "permission_answered")
        .map(|e| &e["answer"])
        .collect();
    assert_eq!(answers, ["always", "allowed", "denied"]);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn old_events_are_dropped_past_4_mib_and_marked() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"big"})).await;
    // Live, every event arrives.
    let live = read_until(&mut ws, is("result")).await;
    assert_eq!(live.iter().filter(|e| e["type"] == "assistant").count(), 3);
    drop(ws);

    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events[0]["type"], "omitted");
    let kept: usize = events.iter().map(|e| e.to_string().len()).sum();
    assert!(kept < 5 * 1024 * 1024, "{kept}");
    // The newest are what stayed.
    assert!(events.iter().any(is("result")));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_second_connection_closes_the_first_with_4001() {
    let server = serve(Some("tok")).await;
    let mut first = server.connect().await;
    start(&mut first).await;
    read_until(&mut first, is("init")).await;
    let mut second = server.connect().await;
    assert_eq!(close_code(&mut first).await, Some(4001));
    // Its messages are not honored; the new one's are.
    let _ = first
        .send(Message::Text(
            json!({"type":"send","text":"stale"}).to_string().into(),
        ))
        .await;
    read_until(&mut second, is("replayed")).await;
    send(&mut second, json!({"type":"send","text":"fresh"})).await;
    read_until(&mut second, is("result")).await;
    let log = server.recorded("stdin");
    assert!(log.contains("fresh") && !log.contains("stale"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_socket_needs_the_token_and_the_checks_of_the_terminal() {
    let server = serve(None).await;
    let (status, body) = server.refused(None).await;
    assert_eq!(status, 403);
    assert_eq!(body["code"], "token_required");

    let server = serve(Some("tok")).await;
    assert_eq!(server.refused(None).await.0, 401);
    assert_eq!(server.refused(Some("wrong")).await.0, 401);
    let origin = format!("http://127.0.0.1:{}", server.port);
    let denied = |r: Result<Ws, _>| match r {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => response.status().as_u16(),
        other => panic!("{:?}", other.map(|_| ())),
    };
    assert_eq!(
        denied(
            server
                .connect_with(Some("tok"), Some("evil.example"), Some(&origin))
                .await
        ),
        403
    );
    assert_eq!(
        denied(
            server
                .connect_with(Some("tok"), None, Some("http://evil.example"))
                .await
        ),
        403
    );
    assert_eq!(
        denied(server.connect_with(Some("tok"), None, None).await),
        403
    );
    // An unknown session is a 404.
    let origin = format!("http://127.0.0.1:{}", server.port);
    let mut request = format!(
        "ws://127.0.0.1:{}/api/sessions/9999/claude?token=tok",
        server.port
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    assert_eq!(
        denied(
            tokio_tungstenite::connect_async(request)
                .await
                .map(|(ws, _)| ws)
        ),
        404
    );
}

#[tokio::test]
async fn the_session_list_needs_the_token_and_reads_the_transcripts() {
    let server = serve(None).await;
    let uri = format!("/api/sessions/{}/claude/sessions", server.session_id);
    let (status, body) = server.http("GET", &uri, false).await;
    assert_eq!(status, 403);
    assert_eq!(body["code"], "token_required");

    let server = serve(Some("tok")).await;
    let uri = format!("/api/sessions/{}/claude/sessions", server.session_id);
    assert_eq!(server.http("GET", &uri, false).await.0, 401);
    let (status, body) = server.http("GET", &uri, true).await;
    assert_eq!((status, body), (200, json!([])));

    server.write_transcript("older", "first question");
    server.write_transcript("busy-one", "<command-name>/x</command-name>");
    server.write_transcript("newer", "second question");
    // A session another process runs: this test process stands in for it.
    let registry = server.home.path().join(".claude/sessions");
    std::fs::create_dir_all(&registry).unwrap();
    std::fs::write(
        registry.join("1.json"),
        json!({"pid": std::process::id(), "sessionId": "newer"}).to_string(),
    )
    .unwrap();
    let (status, body) = server.http("GET", &uri, true).await;
    assert_eq!(status, 200);
    let list = body.as_array().unwrap();
    let ids: Vec<&str> = list
        .iter()
        .map(|s| s["session_id"].as_str().unwrap())
        .collect();
    // `busy-one` has no prompt of the user's: listed, with an empty one.
    assert_eq!(list.len(), 3, "{body}");
    let busy_one = list.iter().find(|s| s["session_id"] == "busy-one").unwrap();
    assert_eq!(busy_one["first_prompt"], "");
    assert!(ids.contains(&"older") && ids.contains(&"newer"));
    let newer = list.iter().find(|s| s["session_id"] == "newer").unwrap();
    assert_eq!(newer["first_prompt"], "second question");
    assert_eq!(newer["running"], true);
    assert!(newer["updated_at"].as_str().unwrap().ends_with('Z'));
    let older = list.iter().find(|s| s["session_id"] == "older").unwrap();
    assert_eq!(older["running"], false);
}

#[tokio::test]
async fn the_session_list_finds_transcripts_of_a_worktree_with_a_long_path() {
    let scripts = TempDir::new().unwrap();
    let command = write_script(scripts.path(), "claude", FAKE_CLAUDE);
    let server = serve_command_in(
        Some("tok"),
        command.to_str().unwrap(),
        Duration::from_secs(5),
        scripts,
        Some(&"d".repeat(200)),
    )
    .await;
    let cwd = server.worktree.canonicalize().unwrap();
    let name = serpiff_core::claude_chat::transcript::project_dir_name(&cwd);
    assert!(name.len() > 200, "{name}");
    // Where Claude Code writes today, and a directory another Claude Code
    // version (another hash) wrote.
    server.write_transcript("own-hash", "first question");
    let other = server
        .home
        .path()
        .join(".claude/projects")
        .join(format!("{}-otherhash", &name[..200]));
    std::fs::create_dir_all(&other).unwrap();
    let line =
        json!({"type":"user","cwd":cwd,"message":{"role":"user","content":"second question"}});
    std::fs::write(other.join("other-hash.jsonl"), line.to_string() + "\n").unwrap();

    let uri = format!("/api/sessions/{}/claude/sessions", server.session_id);
    let (status, body) = server.http("GET", &uri, true).await;
    assert_eq!(status, 200);
    let prompts: std::collections::BTreeMap<&str, &str> = body
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            (
                s["session_id"].as_str().unwrap(),
                s["first_prompt"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        prompts,
        [
            ("own-hash", "first question"),
            ("other-hash", "second question")
        ]
        .into(),
        "{body}"
    );
}

#[tokio::test]
async fn resuming_sends_the_history_first_and_a_running_session_is_refused() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "earlier question");
    let mut ws = server.connect().await;

    // Another process runs it (this test process stands in for it): 409.
    let registry = server.home.path().join(".claude/sessions");
    std::fs::create_dir_all(&registry).unwrap();
    std::fs::write(
        registry.join("1.json"),
        json!({"pid": std::process::id(), "sessionId": "sess-1"}).to_string(),
    )
    .unwrap();
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}}),
    )
    .await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["status"], 409);
    assert_eq!(error["code"], "session_running");
    assert!(server.recorded("argv").is_empty(), "nothing was started");

    // As a branch it is allowed.
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":true}}),
    )
    .await;
    let events = read_until(&mut ws, is("init")).await;
    assert_eq!(events[0]["type"], "started");
    assert_eq!(events[1]["type"], "model");
    assert_eq!(events[2]["type"], "mode");
    assert_eq!(events[3]["type"], "effort");
    assert_eq!(events[4]["type"], "history");
    let history = events[4]["events"].as_array().unwrap();
    assert_eq!(
        history[0],
        json!({"type":"user","text":"earlier question","html":"<p>earlier question</p>\n"})
    );
    assert_eq!(history[1]["type"], "assistant");
    let argv = server.recorded("argv");
    assert!(argv.contains("--resume\nsess-1\n--fork-session"), "{argv}");

    // Not running any more: a plain resume; and a transcript that cannot be
    // read still starts the chat.
    std::fs::remove_file(registry.join("1.json")).unwrap();
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"gone","fork":false}}),
    )
    .await;
    let events = read_until(&mut ws, is("init")).await;
    assert_eq!(events[4]["type"], "history_unavailable");
    assert!(server.recorded("argv").contains("--resume\ngone\n"));
    assert!(!server.recorded("argv").contains("--fork-session"));

    // Not a session id: refused.
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"../x"}}),
    )
    .await;
    assert_eq!(
        read_until(&mut ws, is("error")).await.pop().unwrap()["status"],
        400
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_new_start_replaces_the_conversation() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    let old = server.pid();
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    wait_until_dead(old).await;
    assert_ne!(server.pid(), old);
    // The old conversation is gone from what a reconnect replays.
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(!events.iter().any(is("user")));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn stop_closes_stdin_and_reports_the_exit() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid = server.pid();
    let child = server.child();
    assert!(process_alive(child));
    send(&mut ws, json!({"type":"stop"})).await;
    let exited = read_until(&mut ws, is("exited")).await.pop().unwrap();
    assert_eq!(exited["reason"], "stopped");
    // Then the answer to the stop, once the conversation is forgotten.
    assert_eq!(next_event(&mut ws).await["type"], "stopped");
    wait_until_dead(pid).await;
    // What the process started goes with it.
    wait_until_dead(child).await;
    // Sending now says so.
    send(&mut ws, json!({"type":"send","text":"x"})).await;
    assert_eq!(
        read_until(&mut ws, is("error")).await.pop().unwrap()["code"],
        "not_running"
    );
    // The stop ended the conversation (Issue #1174): a reconnect replays an
    // empty new one.
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["running"], false);
    assert!(events[0]["session_id"].is_null());
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn started_marks_where_a_new_conversation_begins_and_replays_in_order() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    let events = read_until(&mut ws, is("init")).await;
    let types: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(types, ["started", "model", "mode", "effort", "init"]);
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    // A second start: the mark comes again, before the new conversation.
    start(&mut ws).await;
    let events = read_until(&mut ws, is("init")).await;
    assert_eq!(events[0]["type"], "started");
    // The replay holds only the new conversation, started first.
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let types: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(types, ["started", "init", "replayed"]);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn an_init_that_waits_for_the_first_message_is_preceded_by_started() {
    let server = serve_with(Some("tok"), LATE_INIT_CLAUDE, Duration::from_secs(5)).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    assert_eq!(next_event(&mut ws).await["type"], "started");
    for kind in ["model", "mode", "effort"] {
        assert_eq!(next_event(&mut ws).await["type"], kind);
    }
    send(&mut ws, json!({"type":"send","text":"hi"})).await;
    let events = read_until(&mut ws, is("result")).await;
    let types: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(types, ["user", "init", "result"]);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_click_connect_gets_a_slot_back_but_a_plain_one_only_waits() {
    let server = serve(Some("tok")).await;
    // The session lost its slot (docs/design.md §42).
    server
        .service
        .store()
        .release_managed_slot(server.sid())
        .unwrap();
    let mut plain = server.connect().await;
    assert_eq!(close_code(&mut plain).await, Some(1011));
    // `open=1` touches the session and starts the assignment it needs.
    let mut ws = server.connect_open().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events.last().unwrap()["running"], false);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_turn_is_charged_what_it_cost_not_the_process_total() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    for _ in 0..2 {
        send(&mut ws, json!({"type":"send","text":"hello"})).await;
        let result = read_until(&mut ws, is("result")).await.pop().unwrap();
        // The fake's total is 0.5, then 1.0.
        assert_eq!(result["cost_usd"], 0.5);
    }
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_first_turn_of_a_resumed_process_has_no_cost_because_its_total_continues_an_earlier_one()
 {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"abc","fork":false}}),
    )
    .await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    let first = read_until(&mut ws, is("result")).await.pop().unwrap();
    assert!(first["cost_usd"].is_null(), "{first}");
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    let second = read_until(&mut ws, is("result")).await.pop().unwrap();
    assert_eq!(second["cost_usd"], 0.5);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_status_with_a_mode_is_told_and_remembered_but_not_replayed_as_an_event() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"statusmode"})).await;
    let events = read_until(&mut ws, is("result")).await;
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "mode" && e["mode"] == "plan")
    );
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(!events.iter().any(is("mode")));
    assert_eq!(events.last().unwrap()["permission_mode"], "plan");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn started_carries_what_was_resumed_and_a_replay_before_init_knows_it() {
    let server = serve_with(Some("tok"), LATE_INIT_CLAUDE, Duration::from_secs(5)).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"abc","fork":false}}),
    )
    .await;
    let started = read_until(&mut ws, is("started")).await.pop().unwrap();
    assert_eq!(started["resume"], json!({"session_id":"abc","fork":false}));
    // No message yet, so no `init`: the id is known all the same, and the
    // chat counts as running.
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let replayed = events.last().unwrap();
    assert_eq!(replayed["session_id"], "abc");
    assert_eq!(replayed["running"], true);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn stopping_a_busy_chat_interrupts_it_first() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    let pid = server.pid();
    send(&mut ws, json!({"type":"stop"})).await;
    read_until(&mut ws, is("exited")).await;
    wait_until_dead(pid).await;
    assert!(
        server
            .recorded("stdin")
            .contains("\"subtype\":\"interrupt\""),
        "{}",
        server.recorded("stdin")
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn every_stop_is_answered_by_stopped_which_is_not_replayed() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    // Nothing has run: the stop is answered all the same.
    send(&mut ws, json!({"type":"stop"})).await;
    assert_eq!(next_event(&mut ws).await["type"], "stopped");
    // A start, and a stop right behind it: the start is answered first (the
    // messages of a connection are handled in order), the stop's `exited`
    // and `stopped` last.
    start(&mut ws).await;
    send(&mut ws, json!({"type":"stop"})).await;
    let events = read_until(&mut ws, is("stopped")).await;
    let types = kinds(&events);
    let at = |t: &str| types.iter().position(|x| x == t).unwrap();
    assert!(at("started") < at("exited"), "{types:?}");
    assert_eq!(
        types.last().map(String::as_str),
        Some("stopped"),
        "{types:?}"
    );
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(kinds(&events), ["replayed"], "{events:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_stop_with_no_process_forgets_the_conversation() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"stop"})).await;
    read_until(&mut ws, is("exited")).await;
    // The first stop already forgot the conversation.
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert!(events[0]["session_id"].is_null());
    // The second stop has no process to stop: it forgets again, harmlessly.
    send(&mut ws, json!({"type":"stop"})).await;
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["running"], false);
    assert!(events[0]["session_id"].is_null());
    server.hub.stop_session(server.sid()).await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_stop_while_starting_tells_exited_and_forgets_the_conversation() {
    let server = serve(Some("tok")).await;
    // The transcript is a named pipe nobody has written to: the history read
    // of the `start` below waits on it, which keeps the chat starting until
    // the test lets go.
    let cwd = server.worktree.canonicalize().unwrap();
    let dir = serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    std::fs::create_dir_all(&dir).unwrap();
    let fifo = dir.join("sess-1.jsonl");
    let c_path = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);

    let mut first = server.connect().await;
    read_until(&mut first, is("replayed")).await;
    send(
        &mut first,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}}),
    )
    .await;
    // Opening the pipe for writing returns once the history read has opened
    // it for reading: the `start` is waiting for the history, with `started`
    // sent and the chat starting. (Its connection handles nothing else
    // meanwhile, so nothing is read from `first`.) Keeping the writer open
    // keeps the read waiting.
    // (Bounded, so a read that never opens the pipe fails instead of hanging.)
    let path = fifo.clone();
    let writer = tokio::time::timeout(
        TIMEOUT,
        tokio::task::spawn_blocking(move || {
            std::fs::OpenOptions::new().write(true).open(path).unwrap()
        }),
    )
    .await
    .expect("the history read opens the transcript")
    .unwrap();

    // A new connection takes over and is told the chat is running.
    let mut second = server.connect().await;
    let events = read_until(&mut second, is("replayed")).await;
    assert_eq!(events.last().unwrap()["running"], true);

    send(&mut second, json!({"type":"stop"})).await;
    let exited = read_until(&mut second, is("exited")).await.pop().unwrap();
    assert_eq!(exited["reason"], "stopped");
    assert!(exited["code"].is_null());
    assert_eq!(next_event(&mut second).await["type"], "stopped");

    // The stop forgot the conversation, as the stop of a process does.
    drop(second);
    let mut third = server.connect().await;
    let events = read_until(&mut third, is("replayed")).await;
    assert_eq!(events.len(), 1, "{events:?}");
    let replayed = events.last().unwrap();
    assert_eq!(replayed["running"], false);
    assert!(replayed["session_id"].is_null());

    // Let the history read end (an empty transcript has no history): the old
    // `start` finds the chat has moved on and does nothing. Its connection,
    // taken over, is closed only once that `start` has returned.
    drop(writer);
    assert_eq!(close_code(&mut first).await, Some(4001));
    drop(third);
    let mut fourth = server.connect().await;
    let events = read_until(&mut fourth, is("replayed")).await;
    let types: Vec<_> = events.iter().map(|e| e["type"].clone()).collect();
    assert_eq!(types, ["replayed"], "{events:?}");
    server.hub.stop_session(server.sid()).await;
    assert!(server.recorded("argv").is_empty(), "nothing was started");
}

#[tokio::test]
async fn an_account_error_stops_the_process_after_its_result_and_the_next_start_resumes() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid = server.pid();
    send(&mut ws, json!({"type":"send","text":"authfail"})).await;
    let events = read_until(&mut ws, is("exited")).await;
    let types = kinds(&events);
    let at = |t: &str| types.iter().position(|x| x == t).unwrap();
    assert!(
        at("api_error") < at("result") && at("result") < at("exited"),
        "{types:?}"
    );
    assert!(!types.iter().any(|t| t == "assistant"), "{types:?}");
    let api = &events[at("api_error")];
    assert_eq!(api["error"], "authentication_failed");
    assert_eq!(api["message"], "Not logged in · Please run /login");
    assert_eq!(events[at("exited")]["reason"], "account_error");
    wait_until_dead(pid).await;
    // Kept for a reconnect, and only one `exited`; the session id stays.
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let types = kinds(&events);
    assert_eq!(
        types.iter().filter(|t| *t == "exited").count(),
        1,
        "{types:?}"
    );
    assert!(types.iter().any(|t| t == "api_error"));
    let replayed = events.last().unwrap();
    assert_eq!(replayed["running"], false);
    assert_eq!(replayed["session_id"], "fake-session");
    // The next message resumes the session in a new process.
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"fake-session","fork":false}}),
    )
    .await;
    read_until(&mut ws, is("init")).await;
    assert!(server.recorded("argv").contains("--resume\nfake-session"));
    assert_ne!(server.pid(), pid);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_rate_limit_error_does_not_stop_the_process() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid = server.pid();
    send(&mut ws, json!({"type":"send","text":"ratelim"})).await;
    let events = read_until(&mut ws, is("result")).await;
    assert_eq!(
        events.iter().find(|e| e["type"] == "api_error").unwrap()["error"],
        "rate_limit"
    );
    // Still the same process, and it answers the next message.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(process_alive(pid));
    send(&mut ws, json!({"type":"send","text":"again"})).await;
    let events = read_until(&mut ws, is("result")).await;
    assert!(!kinds(&events).iter().any(|t| t == "exited"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_process_that_ends_by_itself_reports_its_exit_with_the_reason() {
    let server = serve_with(
        Some("tok"),
        "echo 'boom: not logged in' >&2\necho 'more noise' >&2\nexit 3",
        Duration::from_secs(5),
    )
    .await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    let exited = read_until(&mut ws, is("exited")).await.pop().unwrap();
    assert_eq!(exited["code"], 3);
    assert_eq!(exited["reason"], "more noise");
    // The exit is kept for a reconnect.
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(events.iter().any(is("exited")));
    assert_eq!(events.last().unwrap()["running"], false);
}

#[tokio::test]
async fn a_missing_claude_is_told_in_exited() {
    let server = serve_command(
        Some("tok"),
        "/nonexistent/claude-for-serpiff-test",
        Duration::from_secs(5),
        TempDir::new().unwrap(),
    )
    .await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    let exited = read_until(&mut ws, is("exited")).await.pop().unwrap();
    assert!(exited["code"].is_null());
    let reason = exited["reason"].as_str().unwrap();
    assert!(
        reason.contains("claude not found") && reason.contains("[suggestions].command"),
        "{reason}"
    );
}

#[tokio::test]
async fn deleting_the_session_stops_the_process_before_the_worktree_goes() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid = server.pid();
    let chat = server.chat();
    assert!(process_alive(pid));

    let (status, _) = server
        .http(
            "DELETE",
            &format!("/api/sessions/{}", server.session_id),
            true,
        )
        .await;
    assert_eq!(status, 204);
    wait_until_dead(pid).await;
    assert_eq!(close_code(&mut ws).await, Some(1001));
    // The chat of a deleted session is gone for good.
    assert!(
        server
            .hub
            .attach(server.sid(), chat, &server.worktree)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn a_process_that_ignores_the_end_of_stdin_is_killed_with_its_children() {
    let server = serve_with(Some("tok"), STUBBORN_CLAUDE, Duration::from_millis(1500)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid = server.pid();
    let child = server.child();
    send(&mut ws, json!({"type":"stop"})).await;
    read_until(&mut ws, is("exited")).await;
    wait_until_dead(pid).await;
    wait_until_dead(child).await;
}

#[tokio::test]
async fn shutdown_stops_the_process_and_closes_the_socket() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid = server.pid();
    server.shutdown.cancel();
    assert_eq!(close_code(&mut ws).await, Some(1001));
    server.hub.stop_all().await;
    wait_until_dead(pid).await;
    assert!(
        server
            .hub
            .attach(server.sid(), server.chat(), &server.worktree)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn taking_the_slot_stops_the_chat_and_an_answering_chat_pins_it() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    assert!(server.hub.busy(server.sid()));
    let pid = server.pid();

    // What the pool does when the slot goes to another session (§42).
    server.hub.discard_session(server.sid()).await;
    wait_until_dead(pid).await;
    assert!(!server.hub.busy(server.sid()));
    assert_eq!(close_code(&mut ws).await, Some(1011));
    // The session lives on: it can connect again.
    assert!(
        server
            .hub
            .attach(server.sid(), server.chat(), &server.worktree)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn an_interrupted_request_is_still_replayed_before_the_result_that_ended_it() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is("result")).await;
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let kinds: Vec<&str> = events.iter().filter_map(|e| e["type"].as_str()).collect();
    let request = kinds.iter().position(|k| *k == "permission_request");
    let result = kinds.iter().position(|k| *k == "result");
    assert!(request.unwrap() < result.unwrap());
    assert!(!events.iter().any(is("permission_answered")));
    assert_eq!(events.last().unwrap()["busy"], false);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn always_allow_changes_the_mode_and_a_failed_control_is_told() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"always":true}),
    )
    .await;
    read_until(&mut ws, is("result")).await;
    send(&mut ws, json!({"type":"set_model","model":"failmodel"})).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["message"], "no such model");
    drop(ws);
    let mut ws = server.connect().await;
    let replayed = read_until(&mut ws, is("replayed")).await.pop().unwrap();
    assert_eq!(replayed["permission_mode"], "acceptEdits");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_control_request_that_is_not_a_permission_gets_an_error_answer() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"unsup"})).await;
    wait_for("the answer", || server.recorded("stdin").contains("hook-1")).await;
    let log = server.recorded("stdin");
    let answer: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(answer["response"]["subtype"], "error");
    assert_eq!(answer["response"]["request_id"], "hook-1");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn an_event_over_4_mib_is_not_kept_and_marks_the_omission() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"huge"})).await;
    let live = read_until(&mut ws, is("result")).await;
    assert!(live.iter().any(is("assistant")));
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events[0]["type"], "omitted");
    assert!(!events.iter().any(is("assistant")));
    assert!(events.iter().any(is("result")));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_failed_set_model_leaves_the_model_as_it_was() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"set_model","model":"failmodel"})).await;
    read_until(&mut ws, is("error")).await;
    drop(ws);
    let mut ws = server.connect().await;
    let replayed = read_until(&mut ws, is("replayed")).await.pop().unwrap();
    assert_eq!(replayed["model"], "fake-model");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn connection_ids_are_not_reused_when_a_chat_is_made_anew() {
    let server = serve(Some("tok")).await;
    let first = server
        .hub
        .attach(server.sid(), server.chat(), &server.worktree)
        .await
        .unwrap();
    server.hub.discard_session(server.sid()).await;
    let second = server
        .hub
        .attach(server.sid(), server.chat(), &server.worktree)
        .await
        .unwrap();
    assert_ne!(first.id, second.id);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn busy_follows_each_send_and_result() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("idle", || !server.hub.busy(server.sid())).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    assert!(server.hub.busy(server.sid()));
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("idle", || !server.hub.busy(server.sid())).await;
    server.hub.stop_session(server.sid()).await;
}

/// The Develop mode's marks (docs/design.md §59): `GET /api/develop/status`
/// says `idle` / `busy` / `permission` for a worktree in the list, `null`
/// without a process, and leaves the sessions out of the list out.
#[tokio::test]
async fn develop_status_follows_the_chat() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    let status = |expected: Value| {
        let server = &server;
        async move {
            let (code, body) = server.http("GET", "/api/develop/status", true).await;
            assert_eq!(code, 200);
            assert_eq!(body, expected);
        }
    };
    // Not in the Develop list yet.
    status(json!([])).await;
    server
        .service
        .store()
        .set_session_develop(sid, true)
        .unwrap();
    // No chat row yet: not listed. The first connection makes the default one.
    status(json!([])).await;
    let chat = server.chat().0;
    status(json!([{"session_id": sid.0, "chat_id": chat, "title": "", "claude": null, "removing": false}])).await;

    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    assert_eq!(
        server.hub.activity(sid, server.chat()),
        Some(ChatActivity::Idle)
    );
    status(json!([{"session_id": sid.0, "chat_id": chat, "title": "", "claude": "idle", "removing": false}])).await;

    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    assert_eq!(
        server.hub.activity(sid, server.chat()),
        Some(ChatActivity::Busy)
    );
    status(json!([{"session_id": sid.0, "chat_id": chat, "title": "hang", "claude": "busy", "removing": false}]))
        .await;
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is("result")).await;

    // (The first message named the chat.)
    // A permission card waiting wins over busy.
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    assert_eq!(
        server.hub.activity(sid, server.chat()),
        Some(ChatActivity::Permission)
    );
    status(
        json!([{"session_id": sid.0, "chat_id": chat, "title": "hang", "claude": "permission", "removing": false}]),
    )
    .await;

    server.hub.stop_session(sid).await;
    assert_eq!(server.hub.activity(sid, server.chat()), None);
}

/// The finished-response mark (docs/design.md §59): an answer that ends in
/// front of a connection is `idle`, also after the connection leaves.
#[tokio::test]
async fn develop_status_an_answer_that_ended_in_front_of_a_connection_stays_idle_after_leaving() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    server.make_develop();
    let activity = || server.hub.activity(sid, server.chat());

    // Seen: the answer ends while connected.
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(activity(), Some(ChatActivity::Idle));
    assert_eq!(server.develop_claude().await, json!("idle"));

    // Leaving afterwards does not make it `done`.
    drop(ws);
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(server.develop_claude().await, json!("idle"));
    }
    server.hub.stop_session(sid).await;
}

#[tokio::test]
async fn develop_status_done_is_cleared_by_connecting() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    server.make_develop();
    let activity = || server.hub.activity(sid, server.chat());
    // The answer ends with no connection (a start by HTTP).
    let (code, _) = server.api_start(json!({"text":"again"})).await;
    assert_eq!(code, 200);
    wait_for("done", || activity() == Some(ChatActivity::Done)).await;
    assert_eq!(server.develop_claude().await, json!("done"));

    // Connecting clears it.
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.develop_claude().await, json!("idle"));
    server.hub.stop_session(sid).await;
}

/// A process that ends by itself while `done` leaves `null` (no process, no
/// mark), and a process started afterwards is `idle`, also once the connection
/// that started it leaves. (The mark's own clearing at the process's end is not
/// observable directly: `activity` says `None` without a process.)
#[tokio::test]
async fn develop_status_after_a_done_process_ends_is_null_then_idle_for_the_next() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    server.make_develop();
    let activity = || server.hub.activity(sid, server.chat());
    server.api_start(json!({"text":"dieafter"})).await;
    wait_for("done", || activity() == Some(ChatActivity::Done)).await;
    wait_for("ended", || activity().is_none()).await;
    assert_eq!(server.develop_claude().await, Value::Null);

    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    drop(ws);
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(server.develop_claude().await, json!("idle"));
    }
    server.hub.stop_session(sid).await;
}

/// The next answer's start clears `done`; it ends `done` again.
#[tokio::test]
async fn develop_status_done_goes_when_the_next_answer_starts() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    server.make_develop();
    let activity = || server.hub.activity(sid, server.chat());
    server.api_start(json!({"text":"twoturns"})).await;
    wait_for("done", || activity() == Some(ChatActivity::Done)).await;
    wait_for("busy", || activity() == Some(ChatActivity::Busy)).await;
    wait_for("done again", || activity() == Some(ChatActivity::Done)).await;
    server.hub.stop_session(sid).await;
}

/// The end of the last background task, after the turn, is the end.
#[tokio::test]
async fn develop_status_is_done_when_the_last_task_ends_unseen() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    server.make_develop();
    let activity = || server.hub.activity(sid, server.chat());
    server.api_start(json!({"text":"taskend"})).await;
    wait_for("busy", || activity() == Some(ChatActivity::Busy)).await;
    wait_for("done", || activity() == Some(ChatActivity::Done)).await;
    server.hub.stop_session(sid).await;
}

/// A background task keeps the chat `busy` (not `done`) after the turn, and a
/// stop leaves no mark.
#[tokio::test]
async fn develop_status_is_busy_not_done_while_a_task_runs_unseen() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    server.make_develop();
    server.api_start(json!({"text":"addtask"})).await;
    wait_for("busy", || {
        server.hub.activity(sid, server.chat()) == Some(ChatActivity::Busy)
    })
    .await;
    // The turn's `result` came; the task keeps it busy, not done.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(server.develop_claude().await, json!("busy"));
    server.hub.stop_session(sid).await;
    assert_eq!(server.develop_claude().await, Value::Null);
}

/// Asks for `controls` with the holding fake, lets it answer them all, and
/// returns what the web is told from there to the `result`, then what a
/// reconnect's `replayed` carries.
async fn held_controls(controls: &[Value]) -> (Vec<Value>, Value) {
    let server = serve_with(Some("tok"), HOLDING_CLAUDE, Duration::from_secs(5)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    for control in controls {
        send(&mut ws, control.clone()).await;
    }
    wait_for("every control request", || {
        server.recorded("stdin").lines().count() >= controls.len()
    })
    .await;
    send(&mut ws, json!({"type":"send","text":"release"})).await;
    let events = read_until(&mut ws, is("result")).await;
    drop(ws);
    let mut ws = server.connect().await;
    let replayed = read_until(&mut ws, is("replayed")).await.pop().unwrap();
    server.hub.stop_session(server.sid()).await;
    (events, replayed)
}

/// The `model` / `mode` / `error` events (the `user` echo and the like left out).
fn told(events: &[Value]) -> Vec<Value> {
    events
        .iter()
        .filter(|e| {
            matches!(
                e["type"].as_str(),
                Some("model" | "mode" | "effort" | "error")
            )
        })
        .cloned()
        .collect()
}

fn kinds(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .map(|e| e["type"].as_str().unwrap().to_string())
        .collect()
}

fn types_of(events: &[Value]) -> Vec<String> {
    told(events)
        .iter()
        .map(|e| e["type"].as_str().unwrap().to_string())
        .collect()
}

fn set_model(model: &str) -> Value {
    json!({"type":"set_model","model":model})
}

fn set_mode(mode: &str) -> Value {
    json!({"type":"set_mode","mode":mode})
}

#[tokio::test]
async fn a_succeeded_set_model_tells_the_model_and_a_failed_one_tells_the_old_one() {
    let (events, _) = held_controls(&[set_model("sonnet")]).await;
    assert_eq!(types_of(&events), ["model"]);
    assert_eq!(told(&events)[0]["model"], "sonnet");

    let (events, replayed) = held_controls(&[set_model("failmodel")]).await;
    assert_eq!(types_of(&events), ["error", "model"]);
    assert_eq!(told(&events)[1]["model"], "m0");
    assert_eq!(replayed["model"], "m0");
}

#[tokio::test]
async fn a_set_mode_tells_the_settled_mode_either_way() {
    let (events, _) = held_controls(&[set_mode("plan")]).await;
    assert_eq!(types_of(&events), ["mode"]);
    assert_eq!(told(&events)[0]["mode"], "plan");

    let (events, _) = held_controls(&[set_mode("dontAsk")]).await;
    assert_eq!(types_of(&events), ["error", "mode"]);
    assert_eq!(told(&events)[1]["mode"], "default");
}

#[tokio::test]
async fn when_the_earlier_of_two_model_changes_fails_the_later_answer_tells_the_model_once() {
    let (events, replayed) = held_controls(&[set_model("failmodel"), set_model("opus")]).await;
    // The error comes alone: another request still waits.
    assert_eq!(types_of(&events), ["error", "model"]);
    assert_eq!(told(&events)[0]["type"], "error");
    assert_eq!(told(&events)[1]["model"], "opus");
    assert_eq!(replayed["model"], "opus");
}

#[tokio::test]
async fn when_the_later_of_two_model_changes_fails_the_earlier_ones_model_stays() {
    let (events, replayed) = held_controls(&[set_model("sonnet"), set_model("failmodel")]).await;
    assert_eq!(types_of(&events), ["error", "model"]);
    assert_eq!(told(&events)[1]["model"], "sonnet");
    assert_eq!(replayed["model"], "sonnet");
}

#[tokio::test]
async fn model_and_mode_requests_are_counted_apart() {
    let (events, replayed) = held_controls(&[
        set_model("failmodel"),
        set_mode("plan"),
        set_model("opus"),
        set_mode("dontAsk"),
    ])
    .await;
    // Answered in the order asked: the first model failure and the mode
    // success each find another request of their kind waiting and say
    // nothing but the error.
    assert_eq!(types_of(&events), ["error", "model", "error", "mode"]);
    assert_eq!(told(&events)[3]["mode"], "plan");
    assert_eq!(events.iter().filter(|e| e["type"] == "model").count(), 1);
    assert_eq!(replayed["model"], "opus");
    assert_eq!(replayed["permission_mode"], "plan");
}

#[tokio::test]
async fn consecutive_mode_changes_tell_only_the_last_settled_mode() {
    let (events, replayed) = held_controls(&[set_mode("plan"), set_mode("acceptEdits")]).await;
    assert_eq!(types_of(&events), ["mode"]);
    assert_eq!(told(&events)[0]["mode"], "acceptEdits");
    assert_eq!(replayed["permission_mode"], "acceptEdits");

    // The later fails: the earlier one's mode stays, told once.
    let (events, replayed) = held_controls(&[set_mode("plan"), set_mode("dontAsk")]).await;
    assert_eq!(types_of(&events), ["error", "mode"]);
    assert_eq!(told(&events)[1]["mode"], "plan");
    assert_eq!(replayed["permission_mode"], "plan");

    // The earlier fails: only the later one's answer tells the mode.
    let (events, _) = held_controls(&[set_mode("dontAsk"), set_mode("plan")]).await;
    assert_eq!(types_of(&events), ["error", "mode"]);
    assert_eq!(told(&events)[1]["mode"], "plan");
}

#[tokio::test]
async fn the_settled_model_is_not_kept_for_a_reconnect() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, set_model("sonnet")).await;
    read_until(&mut ws, is("model")).await;
    drop(ws);
    let mut ws = server.connect().await;
    let replay = read_until(&mut ws, is("replayed")).await;
    assert!(replay.iter().all(|e| e["type"] != "model"));
    assert_eq!(replay.last().unwrap()["model"], "sonnet");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn usage_is_empty_until_a_rate_limit_event_arrives_and_then_merges_per_window() {
    let server = serve(Some("tok")).await;
    let (status, body) = server.http("GET", "/api/claude/usage", true).await;
    assert_eq!(status, 200);
    assert_eq!(body, json!({ "windows": [], "received_at": null }));
    assert_eq!(server.http("GET", "/api/claude/usage", false).await.0, 401);

    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"usage1"})).await;
    let events = read_until(&mut ws, is("result")).await;
    // The web chat never sees the event.
    assert!(events.iter().all(|e| e["type"] != "rate_limit_event"));
    let (_, body) = server.http("GET", "/api/claude/usage", true).await;
    let windows = body["windows"].as_array().unwrap();
    let keys: Vec<&str> = windows.iter().map(|w| w["key"].as_str().unwrap()).collect();
    assert_eq!(keys, ["five_hour", "seven_day"]);
    assert_eq!(windows[0]["utilization"], 0.12);
    assert_eq!(windows[1]["resets_at"], "2026-11-18T19:00:00Z");
    assert_eq!(windows[1]["status"], "allowed");
    assert!(body["received_at"].as_str().unwrap().ends_with('Z'));

    // A later event overwrites its windows and leaves the others.
    send(&mut ws, json!({"type":"send","text":"usage2"})).await;
    read_until(&mut ws, is("result")).await;
    let (_, body) = server.http("GET", "/api/claude/usage", true).await;
    let windows = body["windows"].as_array().unwrap();
    let keys: Vec<&str> = windows.iter().map(|w| w["key"].as_str().unwrap()).collect();
    assert_eq!(keys, ["five_hour", "seven_day", "seven_day_opus"]);
    assert_eq!(windows[0]["utilization"], 0.12);
    assert_eq!(windows[1]["utilization"], 0.05);
    assert_eq!(windows[2]["utilization"], 0.85);
    assert_eq!(windows[2]["status"], "allowed_warning");
}

// == Rewind (docs/design.md §61) ===========================================

const CHAIN: &[(&str, &str, Option<&str>, &str)] = &[
    ("user", "u-one", Some("att"), "first question"),
    ("assistant", "a-one", Some("u-one"), "first answer"),
    ("user", "u-two", Some("a-one"), "second question"),
    ("assistant", "a-two", Some("u-two"), "second answer"),
];

/// Ends the process the way an account error does, which keeps the
/// conversation (a `stop` forgets it, Issue #1174): the chat is left with no
/// process and the session id. Waits for the process to be gone (until then
/// a rewind is refused as `busy`, docs/design.md §61).
async fn end_keeping_the_conversation(server: &Server, ws: &mut Ws) {
    let pid = server.pid();
    send(ws, json!({"type":"send","text":"authfail"})).await;
    let events = read_until(ws, is("exited")).await;
    assert_eq!(events.last().unwrap()["reason"], "account_error");
    wait_until_dead(pid).await;
    wait_for("the stopped process to be reaped", || {
        server.hub.own_pids().is_empty()
    })
    .await;
}

/// A chat that has said one turn (so the session id is known) and a
/// transcript of that session.
async fn rewindable() -> (Server, Ws) {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain("fake-session", CHAIN);
    (server, ws)
}

fn rewind(id: &str, conversation: bool, files: bool) -> Value {
    json!({"type":"rewind","user_message_id":id,"conversation":conversation,"files":files})
}

fn rewind_lines(server: &Server) -> Vec<Value> {
    server
        .recorded("stdin")
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|v| v["request"]["subtype"] == "rewind_files")
        .collect()
}

#[tokio::test]
async fn a_rewind_preview_tells_the_files_relative_to_the_worktree_and_is_not_kept() {
    let (server, mut ws) = rewindable().await;
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    let preview = read_until(&mut ws, is("rewind_preview"))
        .await
        .pop()
        .unwrap();
    assert_eq!(preview["user_message_id"], "u-two");
    assert_eq!(
        preview["files"],
        json!({"can_rewind":true,"changed":["a.txt","/outside/x.txt"],"insertions":1,"deletions":2})
    );
    let lines = rewind_lines(&server);
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0]["request"]["dry_run"], true);
    assert_eq!(lines[0]["request"]["user_message_id"], "u-two");

    // Not replayed to the next connection.
    let mut again = server.connect().await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert!(replay.iter().all(|e| e["type"] != "rewind_preview"));

    // A message that `claude` has no checkpoint for is still an answer.
    send(
        &mut again,
        json!({"type":"rewind_preview","user_message_id":"u-nofiles"}),
    )
    .await;
    let preview = read_until(&mut again, is("rewind_preview"))
        .await
        .pop()
        .unwrap();
    assert_eq!(preview["files"]["can_rewind"], false);
    assert_eq!(
        preview["files"]["error"],
        "No file checkpoint found for this message."
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn rewinding_the_code_restores_the_files_and_keeps_the_conversation() {
    let (server, mut ws) = rewindable().await;
    send(&mut ws, rewind("u-two", false, true)).await;
    let events = read_until(&mut ws, is("rewound")).await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(
        events[0],
        json!({"type":"rewound","user_message_id":"u-two","files_changed":2})
    );
    // A dry run first (it counts the files), then the real one.
    let lines = rewind_lines(&server);
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["request"]["dry_run"], true);
    assert_eq!(lines[1]["request"]["dry_run"], false);
    assert!(!server.recorded("argv").contains("--resume"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn rewinding_the_code_without_a_process_resumes_the_session_and_stops_it_again() {
    let (server, mut ws) = rewindable().await;
    end_keeping_the_conversation(&server, &mut ws).await;
    send(&mut ws, rewind("u-two", false, true)).await;
    let events = read_until(&mut ws, is("rewound")).await;
    assert_eq!(events.last().unwrap()["files_changed"], 2);
    // Nothing is told of the process that did it.
    assert!(events.iter().all(|e| e["type"] != "exited"), "{events:?}");
    let argv = server.recorded("argv");
    assert!(argv.contains("--resume\nfake-session"), "{argv}");
    assert!(!argv.contains("--fork-session") && !argv.contains("--resume-session-at"));
    // It is stopped: the chat is as it was, with no process.
    wait_until_dead(server.pid()).await;
    let mut again = server.connect().await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert_eq!(replay.last().unwrap()["running"], false);
    assert_eq!(
        replay.iter().filter(|e| e["type"] == "exited").count(),
        1,
        "{replay:?}"
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_preview_without_a_process_does_not_leave_one_either() {
    let (server, mut ws) = rewindable().await;
    end_keeping_the_conversation(&server, &mut ws).await;
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    let events = read_until(&mut ws, is("rewind_preview")).await;
    assert!(events.iter().all(|e| e["type"] != "exited"), "{events:?}");
    wait_until_dead(server.pid()).await;
    let mut again = server.connect().await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert_eq!(replay.last().unwrap()["running"], false);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_process_started_only_to_rewind_files_that_dies_is_not_told_as_exited() {
    let (server, mut ws) = rewindable().await;
    end_keeping_the_conversation(&server, &mut ws).await;
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-diesoon"}),
    )
    .await;
    let events = read_until(&mut ws, is("error")).await;
    assert_eq!(events.last().unwrap()["code"], "not_running");
    assert!(events.iter().all(|e| e["type"] != "exited"), "{events:?}");
    let mut again = server.connect().await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert_eq!(replay.last().unwrap()["running"], false);
    assert_eq!(
        replay.iter().filter(|e| e["type"] == "exited").count(),
        1,
        "{replay:?}"
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_replay_while_files_are_rewound_by_a_process_of_their_own_says_not_running() {
    let (server, mut ws) = rewindable().await;
    end_keeping_the_conversation(&server, &mut ws).await;
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-slowrw"}),
    )
    .await;
    wait_for("the rewind request", || {
        server.recorded("stdin").contains("u-slowrw")
    })
    .await;
    let mut again = server.connect().await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert_eq!(replay.last().unwrap()["running"], false);
    assert_eq!(replay.last().unwrap()["busy"], false);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_preview_is_told_without_waiting_for_its_process_to_end() {
    let (server, mut ws) = rewindable().await;
    end_keeping_the_conversation(&server, &mut ws).await;
    let began = std::time::Instant::now();
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-stubborn"}),
    )
    .await;
    read_until(&mut ws, is("rewind_preview")).await;
    // The grace period is 5 s: the answer did not wait for it.
    assert!(
        began.elapsed() < Duration::from_secs(4),
        "{:?}",
        began.elapsed()
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_process_still_being_stopped_is_ours_and_not_another_one_with_the_session_open() {
    let (server, mut ws) = rewindable().await;
    end_keeping_the_conversation(&server, &mut ws).await;
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-stubborn"}),
    )
    .await;
    read_until(&mut ws, is("rewind_preview")).await;
    // The real claude registers itself like this, and the process is still
    // alive: it takes a while to go.
    let registry = server.home.path().join(".claude/sessions");
    std::fs::create_dir_all(&registry).unwrap();
    std::fs::write(
        registry.join("2.json"),
        json!({"pid": server.pid(), "sessionId": "fake-session"}).to_string(),
    )
    .unwrap();
    assert!(process_alive(server.pid()));
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    let events = read_until(&mut ws, |e| {
        e["type"] == "rewind_preview" || e["type"] == "error"
    })
    .await;
    assert_eq!(
        events.last().unwrap()["type"],
        "rewind_preview",
        "{events:?}"
    );
    // Stopping the session waits for the one being stopped.
    let pid = server.pid();
    server.hub.stop_session(server.sid()).await;
    assert!(!process_alive(pid));
}

#[tokio::test]
async fn stop_while_a_process_rewinds_files_forgets_the_chat_like_one_without_a_process() {
    let (server, mut ws) = rewindable().await;
    end_keeping_the_conversation(&server, &mut ws).await;
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-slowrw"}),
    )
    .await;
    wait_for("the rewind request", || {
        server.recorded("stdin").contains("u-slowrw")
    })
    .await;
    let mut other = server.connect().await;
    read_until(&mut other, is("replayed")).await;
    send(&mut other, json!({"type":"stop"})).await;
    assert_eq!(next_event(&mut other).await["type"], "stopped");
    let mut again = server.connect().await;
    let replay = read_until(&mut again, is("replayed")).await;
    let replayed = replay.last().unwrap();
    assert_eq!(replayed["running"], false);
    assert!(replayed["session_id"].is_null(), "{replayed}");
    assert!(replay.iter().all(|e| e["type"] != "exited"), "{replay:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn rewinding_the_conversation_restarts_at_the_parent_and_hands_back_the_text() {
    let (server, mut ws) = rewindable().await;
    send(&mut ws, rewind("u-two", true, false)).await;
    let events = read_until(&mut ws, is("rewound")).await;
    // The restart tells the model and the mode once each, the ones shown
    // (the chosen model, which `rewindable`'s start gave, not `init`'s).
    let told_model: Vec<&Value> = events.iter().filter(|e| e["type"] == "model").collect();
    let told_mode: Vec<&Value> = events.iter().filter(|e| e["type"] == "mode").collect();
    assert_eq!(told_model.len(), 1, "{events:?}");
    assert_eq!(told_model[0]["model"], "opus");
    assert_eq!(told_mode.len(), 1, "{events:?}");
    assert_eq!(told_mode[0]["mode"], "default");
    let events: Vec<&Value> = events
        .iter()
        .filter(|e| !["init", "model", "mode", "effort"].contains(&e["type"].as_str().unwrap()))
        .collect();
    assert_eq!(events[0]["type"], "started");
    assert_eq!(
        events[0]["resume"],
        json!({"session_id":"fake-session","fork":false})
    );
    assert_eq!(events[1]["type"], "history");
    assert_eq!(
        events[1]["events"][0],
        json!({"type":"user","text":"first question","html":"<p>first question</p>\n","uuid":"u-one"})
    );
    assert_eq!(events[1]["events"].as_array().unwrap().len(), 2);
    assert_eq!(
        events[2],
        &json!({"type":"rewound","user_message_id":"u-two","text":"second question","files_changed":0})
    );
    wait_for("the restarted process", || {
        server
            .recorded("argv")
            .contains("--resume\nfake-session\n--resume-session-at\na-one")
    })
    .await;
    assert!(rewind_lines(&server).is_empty());

    // The same conversation is started again (a stop would forget the whole
    // conversation, Issue #1174): the rewind point is carried until a message
    // is sent.
    let resume = json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"fake-session"}});
    // The fake writes its argv at launch: a fresh file is the new process's.
    std::fs::remove_file(server.scripts.path().join("argv")).unwrap();
    send(&mut ws, resume.clone()).await;
    let history = read_until(&mut ws, is("history")).await.pop().unwrap();
    assert_eq!(history["events"].as_array().unwrap().len(), 2);
    wait_for("--resume-session-at again", || {
        server
            .recorded("argv")
            .contains("--resume-session-at\na-one")
    })
    .await;

    // A message sent drops it.
    send(&mut ws, json!({"type":"send","text":"new second"})).await;
    read_until(&mut ws, is("result")).await;
    std::fs::remove_file(server.scripts.path().join("argv")).unwrap();
    send(&mut ws, resume.clone()).await;
    read_until(&mut ws, is("history")).await;
    wait_for("a plain resume", || {
        let argv = server.recorded("argv");
        argv.contains("--resume\nfake-session") && !argv.contains("--resume-session-at")
    })
    .await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_rewind_point_is_dropped_by_another_conversation() {
    let (server, mut ws) = rewindable().await;
    send(&mut ws, rewind("u-two", true, false)).await;
    read_until(&mut ws, is("rewound")).await;
    // Another session is chosen: no `--resume-session-at`.
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"other"}}),
    )
    .await;
    read_until(&mut ws, is("history_unavailable")).await;
    wait_for("the other session", || {
        let argv = server.recorded("argv");
        argv.contains("--resume\nother") && !argv.contains("--resume-session-at")
    })
    .await;
    // Back to the first one: its rewind point is gone too.
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"fake-session"}}),
    )
    .await;
    let history = read_until(&mut ws, is("history")).await.pop().unwrap();
    assert_eq!(history["events"].as_array().unwrap().len(), 4);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn rewinding_to_the_first_message_starts_a_new_conversation() {
    let (server, mut ws) = rewindable().await;
    send(&mut ws, rewind("u-one", true, false)).await;
    let events = read_until(&mut ws, is("rewound")).await;
    let events: Vec<&Value> = events
        .iter()
        .filter(|e| !["init", "model", "mode", "effort"].contains(&e["type"].as_str().unwrap()))
        .collect();
    assert_eq!(events.len(), 2, "{events:?}");
    assert_eq!(events[0]["type"], "started");
    assert_eq!(events[0]["resume"], Value::Null);
    assert_eq!(events[1]["text"], "first question");
    wait_for("the new process", || {
        let argv = server.recorded("argv");
        argv.contains("--permission-mode") && !argv.contains("--resume")
    })
    .await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn code_then_conversation_when_both_are_asked() {
    let (server, mut ws) = rewindable().await;
    send(&mut ws, rewind("u-two", true, true)).await;
    let events = read_until(&mut ws, is("rewound")).await;
    let events: Vec<&Value> = events
        .iter()
        .filter(|e| !["init", "model", "mode", "effort"].contains(&e["type"].as_str().unwrap()))
        .collect();
    assert_eq!(
        events
            .iter()
            .map(|e| e["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["started", "history", "rewound"]
    );
    assert_eq!(events[2]["text"], "second question");
    assert_eq!(events[2]["files_changed"], 2);
    // The files were rewound by the old process, before it went.
    assert_eq!(rewind_lines(&server).len(), 2);
    wait_for("the restarted process", || {
        server
            .recorded("argv")
            .contains("--resume-session-at\na-one")
    })
    .await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_rewind_is_refused_while_busy_or_for_an_unknown_message_or_without_a_choice() {
    let (server, mut ws) = rewindable().await;
    send(&mut ws, rewind("u-nowhere", true, true)).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(
        (error["status"].as_u64(), error["code"].as_str()),
        (Some(404), Some("message_not_found"))
    );
    // Nothing was touched.
    assert!(rewind_lines(&server).is_empty());

    send(&mut ws, rewind("u-two", false, false)).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(
        (error["status"].as_u64(), error["code"].as_str()),
        (Some(400), Some("invalid_request"))
    );
    send(&mut ws, rewind("../x", true, false)).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["status"], 400);

    // Answering (the fake never answers `hang`).
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    send(&mut ws, rewind("u-two", true, true)).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(
        (error["status"].as_u64(), error["code"].as_str()),
        (Some(409), Some("busy"))
    );
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "busy");
    assert!(rewind_lines(&server).is_empty());
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn files_that_cannot_be_rewound_stop_the_whole_rewind() {
    let (server, mut ws) = rewindable().await;
    server.write_chain(
        "fake-session",
        &[
            ("user", "u-one", Some("att"), "first question"),
            ("assistant", "a-one", Some("u-one"), "first answer"),
            ("user", "u-nofiles", Some("a-one"), "second question"),
        ],
    );
    send(&mut ws, rewind("u-nofiles", true, true)).await;
    let events = read_until(&mut ws, is("error")).await;
    let error = events.last().unwrap();
    assert_eq!(error["status"], 409);
    assert_eq!(error["code"], "cannot_rewind_files");
    assert_eq!(
        error["message"],
        "No file checkpoint found for this message."
    );
    // The conversation was not rewound.
    assert!(events.iter().all(|e| e["type"] != "started"));
    assert!(!server.recorded("argv").contains("--resume"));
    // Conversation only does not need the files.
    send(&mut ws, rewind("u-nofiles", true, false)).await;
    let rewound = read_until(&mut ws, is("rewound")).await.pop().unwrap();
    assert_eq!(rewound["text"], "second question");
    server.hub.stop_session(server.sid()).await;
}

fn register_other_process(server: &Server, session_id: &str) {
    // This test process stands in for another Claude Code process.
    let registry = server.home.path().join(".claude/sessions");
    std::fs::create_dir_all(&registry).unwrap();
    std::fs::write(
        registry.join("1.json"),
        json!({"pid": std::process::id(), "sessionId": session_id}).to_string(),
    )
    .unwrap();
}

#[tokio::test]
async fn a_conversation_rewind_that_cannot_start_changes_nothing_and_says_only_the_error() {
    let (server, mut ws) = rewindable().await;
    register_other_process(&server, "fake-session");
    send(&mut ws, rewind("u-two", true, false)).await;
    let events = read_until(&mut ws, is("error")).await;
    assert_eq!(events.last().unwrap()["code"], "session_running");
    assert!(events.iter().all(|e| e["type"] != "started"));
    // The process was not stopped and nothing is carried to the next start.
    send(&mut ws, json!({"type":"send","text":"still here"})).await;
    read_until(&mut ws, is("result")).await;
    let rest = tokio::time::timeout(Duration::from_millis(1500), next_event(&mut ws)).await;
    assert!(rest.is_err(), "unexpected {rest:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn code_is_not_rewound_by_a_process_started_on_a_session_another_process_has_open() {
    let (server, mut ws) = rewindable().await;
    end_keeping_the_conversation(&server, &mut ws).await;
    register_other_process(&server, "fake-session");
    std::fs::remove_file(server.scripts.path().join("argv")).unwrap();
    send(&mut ws, rewind("u-two", false, true)).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "session_running");
    assert!(server.recorded("argv").is_empty(), "nothing was started");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_slot_is_in_use_through_the_restart_of_a_conversation_rewind() {
    // The old process does not end when its stdin is closed, and the grace
    // period is long: `start`'s `stop_process` waits for it, which is the
    // gap between the code (not rewound here) and the new process.
    let server = serve_with(Some("tok"), FAKE_CLAUDE, Duration::from_secs(60)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"nolisten"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain("fake-session", CHAIN);
    let (pid, child) = (server.pid(), server.child());
    assert!(!server.hub.busy(server.sid()), "idle before the rewind");

    send(&mut ws, rewind("u-two", true, false)).await;
    // `take_proc` removes the process under the lock `activity` reads: with
    // none left, `start` is waiting for the old one to end.
    wait_for("start to be stopping the old process", || {
        server.hub.activity(server.sid(), server.chat()).is_none()
    })
    .await;
    // No process, no pending answer: only the rewind itself is in use.
    assert!(
        server.hub.busy(server.sid()),
        "the restart of the conversation counts as in use"
    );

    // The old process goes: `start` goes on and tells `rewound`.
    // SAFETY: plain SIGKILL to the processes of the fake claude.
    unsafe {
        libc_kill(pid as i32, 9);
        libc_kill(child as i32, 9);
    }
    let rest = read_until(&mut ws, is("rewound")).await;
    assert!(rest.iter().any(|e| e["type"] == "history"), "{rest:?}");
    wait_for("the rewind to end", || !server.hub.busy(server.sid())).await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_rewind_that_fails_gives_the_slot_back() {
    let (server, mut ws) = rewindable().await;
    // Refused on its input, and on a message that is not in the transcript.
    send(&mut ws, rewind("u-two", false, false)).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "invalid_request");
    wait_for("the slot back", || !server.hub.busy(server.sid())).await;
    send(&mut ws, rewind("u-missing", true, true)).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "message_not_found");
    wait_for("the slot back", || !server.hub.busy(server.sid())).await;
    // Refused after the code was tried (`rewind_code` fails).
    server.write_chain(
        "fake-session",
        &[
            ("user", "u-one", Some("att"), "first question"),
            ("assistant", "a-one", Some("u-one"), "first answer"),
            ("user", "u-nofiles", Some("a-one"), "second question"),
        ],
    );
    send(&mut ws, rewind("u-nofiles", true, true)).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "cannot_rewind_files");
    wait_for("the slot back", || !server.hub.busy(server.sid())).await;
    server.hub.stop_session(server.sid()).await;
}

/// A chat whose old process ignores its stdin (and the grace period is long),
/// with a conversation `rewind` of `u-two` on `ws` that is stuck in `start`
/// waiting for that process to end: the gap in which an old connection's
/// work overlaps a new one's. The pids to kill to let it go on.
async fn rewind_waiting_for_the_old_process() -> (Server, Ws, (u32, u32)) {
    let server = serve_with(Some("tok"), FAKE_CLAUDE, Duration::from_secs(60)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"nolisten"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain("fake-session", CHAIN);
    let pids = (server.pid(), server.child());
    send(&mut ws, rewind("u-two", true, false)).await;
    // `take_proc` removes the process under the lock `activity` reads: with
    // none left, `start` is waiting for the old one to end.
    wait_for("the rewind to be stopping the old process", || {
        server.hub.activity(server.sid(), server.chat()).is_none()
    })
    .await;
    (server, ws, pids)
}

fn kill_old((pid, child): (u32, u32)) {
    // SAFETY: plain SIGKILL to the processes of the fake claude.
    unsafe {
        libc_kill(pid as i32, 9);
        libc_kill(child as i32, 9);
    }
}

#[tokio::test]
async fn a_second_rewind_or_preview_is_refused_while_a_rewind_is_handled() {
    let (server, _ws, pids) = rewind_waiting_for_the_old_process().await;
    assert!(server.hub.busy(server.sid()));

    // A new connection replaces the first, whose rewind runs on.
    let mut second = server.connect().await;
    read_until(&mut second, is("replayed")).await;
    send(&mut second, rewind("u-two", true, false)).await;
    let error = read_until(&mut second, is("error")).await.pop().unwrap();
    assert_eq!(error["status"], 409, "{error}");
    assert_eq!(error["code"], "busy");
    send(
        &mut second,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    let error = read_until(&mut second, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "busy");
    // Refusing counted nothing: the first rewind alone holds the slot, and
    // the refusals did not end it.
    assert!(server.hub.busy(server.sid()));
    assert!(
        rewind_lines(&server).is_empty(),
        "the preview did not start a process"
    );

    kill_old(pids);
    wait_for("the rewind to end", || !server.hub.busy(server.sid())).await;
    // The slot is free again.
    send(&mut second, rewind("u-two", true, false)).await;
    read_until(&mut second, is("rewound")).await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn an_old_connections_rewind_does_not_replace_the_conversation_of_the_new_one() {
    let (server, _ws, pids) = rewind_waiting_for_the_old_process().await;
    let mut second = server.connect().await;
    read_until(&mut second, is("replayed")).await;
    start(&mut second).await;
    read_until(&mut second, is("started")).await;
    wait_for("the new process", || new_pid(&server, pids.0).is_some()).await;
    let fresh = new_pid(&server, pids.0).unwrap();

    // The old process goes: the old `rewind` goes on, gives up its `start`
    // and tells nothing to the connection that is not its own.
    kill_old(pids);
    wait_for("the rewind to end", || !server.hub.busy(server.sid())).await;
    assert!(process_alive(fresh), "the new process was not touched");
    assert_eq!(server.hub.own_pids(), HashSet::from([fresh]));
    assert!(!server.recorded("argv").contains("--resume"));
    // Nothing of the old rewind came: the next event is this answer.
    send(&mut second, json!({"type":"send","text":"hello"})).await;
    let events = read_until(&mut second, is("result")).await;
    let types = types_of(&events);
    assert!(
        types.iter().all(|t| t != "history" && t != "started"),
        "{types:?}"
    );
    assert!(
        !server.recorded("argv").contains("--resume"),
        "no process was started on the session"
    );
    server.hub.stop_session(server.sid()).await;
}

/// The pid the fake `claude` last wrote, if it is not `old`.
fn new_pid(server: &Server, old: u32) -> Option<u32> {
    server
        .recorded("pid")
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|pid| *pid != old)
}

#[tokio::test]
async fn an_old_connections_start_tells_the_new_one_that_the_process_it_stopped_is_gone() {
    let (server, _ws, pids) = rewind_waiting_for_the_old_process().await;
    let mut second = server.connect().await;
    read_until(&mut second, is("replayed")).await;
    kill_old(pids);
    // Nothing else happened meanwhile: the screen of the new connection
    // would show the stopped process as running, so it is told.
    let events = read_until(&mut second, is("exited")).await;
    let exited = events.last().unwrap();
    assert_eq!(exited["reason"], "stopped", "{exited}");
    wait_for("the rewind to end", || !server.hub.busy(server.sid())).await;
    assert!(server.hub.own_pids().is_empty());
    // Kept: a reconnect sees it too.
    let mut third = server.connect().await;
    let replay = read_until(&mut third, is("replayed")).await;
    assert!(replay.iter().any(is("exited")), "{replay:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn overlapping_starts_leave_one_process_and_none_unaccounted_for() {
    let server = serve_with(Some("tok"), FAKE_CLAUDE, Duration::from_secs(60)).await;
    let mut first = server.connect().await;
    start(&mut first).await;
    send(&mut first, json!({"type":"send","text":"nolisten"})).await;
    read_until(&mut first, is("result")).await;
    let pids = (server.pid(), server.child());
    // The first `start` waits for the old process to end.
    start(&mut first).await;
    wait_for("the start to be stopping the old process", || {
        server.hub.activity(server.sid(), server.chat()).is_none()
    })
    .await;
    let mut second = server.connect().await;
    read_until(&mut second, is("replayed")).await;
    start(&mut second).await;
    read_until(&mut second, is("started")).await;
    wait_for("the new process", || new_pid(&server, pids.0).is_some()).await;
    let fresh = new_pid(&server, pids.0).unwrap();

    kill_old(pids);
    // The first connection was replaced: its close (4001) is read only after
    // its `start` has returned, which is what it must do having given up.
    assert_eq!(close_code(&mut first).await, Some(4001));
    assert_eq!(server.hub.own_pids(), HashSet::from([fresh]));
    assert!(process_alive(fresh));
    send(&mut second, json!({"type":"send","text":"hello"})).await;
    let events = read_until(&mut second, is("result")).await;
    assert!(
        types_of(&events).iter().all(|t| t != "started"),
        "{events:?}"
    );
    assert_eq!(new_pid(&server, pids.0), Some(fresh));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn nothing_is_started_for_rewinding_while_a_start_waits_for_the_old_process() {
    let server = serve_with(Some("tok"), FAKE_CLAUDE, Duration::from_secs(60)).await;
    let mut first = server.connect().await;
    start(&mut first).await;
    send(&mut first, json!({"type":"send","text":"nolisten"})).await;
    read_until(&mut first, is("result")).await;
    server.write_chain("fake-session", CHAIN);
    let pids = (server.pid(), server.child());
    start(&mut first).await;
    wait_for("the start to be stopping the old process", || {
        server.hub.activity(server.sid(), server.chat()).is_none()
    })
    .await;
    let mut second = server.connect().await;
    let replay = read_until(&mut second, is("replayed")).await;
    // Told to a connection that attaches as not running (nothing is), and
    // not as the slot in use.
    assert!(!server.hub.busy(server.sid()));
    assert_eq!(replay.last().unwrap()["running"], false, "{replay:?}");
    send(
        &mut second,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    let error = read_until(&mut second, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "busy", "{error}");
    send(&mut second, rewind("u-two", false, true)).await;
    let error = read_until(&mut second, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "busy", "{error}");
    assert!(rewind_lines(&server).is_empty(), "no process was started");
    assert_eq!(server.pid(), pids.0, "no process was started");

    // The start gives up (its connection was replaced); the refusal ends
    // with it.
    kill_old(pids);
    assert_eq!(close_code(&mut first).await, Some(4001));
    send(
        &mut second,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    read_until(&mut second, is("rewind_preview")).await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_rewind_files_is_refused_while_another_awaits_its_answer() {
    let (server, mut ws) = rewindable().await;
    server.write_chain(
        "fake-session",
        &[
            ("user", "u-one", Some("att"), "first question"),
            ("assistant", "a-one", Some("u-one"), "first answer"),
            ("user", "u-slowrw", Some("a-one"), "second question"),
        ],
    );
    // The fake `claude` never answers this one.
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-slowrw"}),
    )
    .await;
    wait_for("the request", || rewind_lines(&server).len() == 1).await;
    let mut second = server.connect().await;
    read_until(&mut second, is("replayed")).await;
    send(
        &mut second,
        json!({"type":"rewind_preview","user_message_id":"u-one"}),
    )
    .await;
    let error = read_until(&mut second, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "busy", "{error}");
    send(&mut second, rewind("u-one", false, true)).await;
    let error = read_until(&mut second, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "busy", "{error}");
    assert_eq!(rewind_lines(&server).len(), 1, "nothing more was sent");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn code_restored_by_an_old_connections_rewind_is_told_to_the_new_one() {
    let server = serve_with(Some("tok"), FAKE_CLAUDE, Duration::from_secs(60)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain(
        "fake-session",
        &[
            ("user", "u-one", Some("att"), "first question"),
            ("assistant", "a-one", Some("u-one"), "first answer"),
            ("user", "u-holdreal", Some("a-one"), "second question"),
            ("assistant", "a-two", Some("u-holdreal"), "second answer"),
        ],
    );
    let pids = (server.pid(), server.child());
    // The code is restored; the process then does not end, so `start` waits.
    send(&mut ws, rewind("u-holdreal", true, true)).await;
    wait_for("the rewind to be stopping the process", || {
        server.hub.activity(server.sid(), server.chat()).is_none()
            && rewind_lines(&server).len() == 2
    })
    .await;
    let mut second = server.connect().await;
    read_until(&mut second, is("replayed")).await;
    kill_old(pids);
    let events = read_until(&mut second, is("rewound")).await;
    let rewound = events.last().unwrap();
    assert_eq!(rewound["user_message_id"], "u-holdreal");
    assert_eq!(rewound["files_changed"], 2);
    assert_eq!(rewound["late"], true);
    assert!(rewound.get("text").is_none(), "{rewound}");
    assert!(events.iter().all(|e| e["type"] != "history"), "{events:?}");
    // Not kept.
    wait_for("the rewind to end", || !server.hub.busy(server.sid())).await;
    let mut third = server.connect().await;
    let replay = read_until(&mut third, is("replayed")).await;
    assert!(replay.iter().all(|e| e["type"] != "rewound"), "{replay:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_slash_command_gets_no_uuid_for_the_web() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"/compact"})).await;
    let user = read_until(&mut ws, is("user")).await.pop().unwrap();
    assert!(user.get("uuid").is_none(), "{user}");
    // The id is still on stdin.
    wait_for("stdin", || !server.recorded("stdin").is_empty()).await;
    let stdin: Value =
        serde_json::from_str(server.recorded("stdin").lines().next().unwrap()).unwrap();
    assert!(stdin["uuid"].is_string());
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn both_with_a_session_open_elsewhere_changes_nothing_and_rewinds_no_files() {
    let (server, mut ws) = rewindable().await;
    register_other_process(&server, "fake-session");
    send(&mut ws, rewind("u-two", true, true)).await;
    let events = read_until(&mut ws, is("error")).await;
    assert_eq!(events.last().unwrap()["code"], "session_running");
    assert!(events.iter().all(|e| e["type"] != "rewound"));
    // The files were not touched.
    assert!(rewind_lines(&server).is_empty());
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn files_rewound_before_a_failed_restart_are_still_told() {
    let (server, mut ws) = rewindable().await;
    // The running process goes on; a new one can no longer be started.
    std::fs::remove_file(server.scripts.path().join("claude")).unwrap();
    send(&mut ws, rewind("u-two", true, true)).await;
    let events = read_until(&mut ws, is("rewound")).await;
    let types: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(
        types,
        [
            "started", "model", "mode", "effort", "history", "exited", "rewound"
        ],
        "{events:?}"
    );
    let rewound = events.last().unwrap();
    assert_eq!(rewound["files_changed"], 2);
    assert!(rewound.get("text").is_none());
    assert_eq!(rewind_lines(&server).len(), 2);
    server.hub.stop_session(server.sid()).await;
}

// == Answers to `rewind_files` after the wait for them ended (§61) ==========

const LATE_CHAIN: &[(&str, &str, Option<&str>, &str)] = &[
    ("user", "u-one", Some("att"), "first question"),
    ("assistant", "a-one", Some("u-one"), "first answer"),
    ("user", "u-latereal", Some("a-one"), "second question"),
    ("assistant", "a-late", Some("u-latereal"), "second answer"),
    ("user", "u-latestop", Some("a-late"), "third question"),
    ("assistant", "a-stop", Some("u-latestop"), "third answer"),
    ("user", "u-latecant", Some("a-stop"), "fourth question"),
];

/// Like [`rewindable`], with a hub that waits only 1.5 s for `rewind_files`.
async fn rewindable_short() -> (Server, Ws) {
    let scripts = TempDir::new().unwrap();
    let command = write_script(scripts.path(), "claude", FAKE_CLAUDE);
    let server = serve_command_full(
        Some("tok"),
        command.to_str().unwrap(),
        Duration::from_secs(5),
        scripts,
        None,
        Some(Duration::from_millis(1500)),
        None,
        None,
    )
    .await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain("fake-session", LATE_CHAIN);
    (server, ws)
}

/// [`rewindable`] with [`LATE_CHAIN`], for a rewind that is stopped before it
/// times out.
async fn rewindable_late_chain() -> (Server, Ws) {
    let (server, ws) = rewindable().await;
    server.write_chain("fake-session", LATE_CHAIN);
    (server, ws)
}

/// Long enough for a late answer (4 s after its request) to have come.
async fn wait_for_a_late_answer_that_must_not_come() {
    tokio::time::sleep(Duration::from_secs(6)).await;
}

#[tokio::test]
async fn a_late_answer_to_a_real_rewind_is_told_after_the_timeout() {
    let (server, mut ws) = rewindable_short().await;
    send(&mut ws, rewind("u-latereal", false, true)).await;
    let events = read_until(&mut ws, is("error")).await;
    assert_eq!(events.last().unwrap()["code"], "rewind_timeout");
    assert!(events.iter().all(|e| e["type"] != "rewound"), "{events:?}");
    let events = read_until(&mut ws, is("rewound")).await;
    let rewound = events.last().unwrap();
    assert_eq!(rewound["user_message_id"], "u-latereal");
    assert_eq!(rewound["files_changed"], 2);
    assert_eq!(rewound["late"], true);
    assert!(rewound.get("text").is_none(), "{rewound}");
    // Not kept.
    let mut again = server.connect().await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert!(replay.iter().all(|e| e["type"] != "rewound"), "{replay:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_late_answer_to_a_dry_run_is_dropped() {
    let (server, mut ws) = rewindable_short().await;
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-latedry"}),
    )
    .await;
    let events = read_until(&mut ws, is("error")).await;
    assert_eq!(events.last().unwrap()["code"], "rewind_timeout");
    wait_for_a_late_answer_that_must_not_come().await;
    // What came meanwhile is before this answer.
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    let events = read_until(&mut ws, is("rewind_preview")).await;
    assert!(
        events
            .iter()
            .all(|e| e["type"] != "rewound" && e["type"] != "error"),
        "{events:?}"
    );
    assert_eq!(events.last().unwrap()["user_message_id"], "u-two");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_late_answer_is_told_when_the_process_was_stopped_while_waiting() {
    let (server, mut ws) = rewindable_late_chain().await;
    // The conversation of `ws` goes on in `other`, which stops the process
    // (its answer comes 2 s after the request, well within the 5 s grace).
    send(&mut ws, rewind("u-latestop", false, true)).await;
    wait_for("the real rewind request", || {
        rewind_lines(&server).len() == 2
    })
    .await;
    let mut other = server.connect().await;
    read_until(&mut other, is("replayed")).await;
    send(&mut other, json!({"type":"stop"})).await;
    let events = read_until(&mut other, is("rewound")).await;
    let rewound = events.last().unwrap();
    assert_eq!(rewound["user_message_id"], "u-latestop");
    assert_eq!(rewound["files_changed"], 2);
    assert_eq!(rewound["late"], true);
    assert!(rewound.get("text").is_none(), "{rewound}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_late_answer_reaches_the_web_through_the_grace_of_a_process_stopped_for_rewinding() {
    let (server, mut ws) = rewindable_short().await;
    end_keeping_the_conversation(&server, &mut ws).await;
    // A process of its own for the rewind; it is stopped when the wait times
    // out, and answers during the grace period.
    send(&mut ws, rewind("u-latereal", false, true)).await;
    let events = read_until(&mut ws, is("error")).await;
    assert_eq!(events.last().unwrap()["code"], "rewind_timeout");
    let events = read_until(&mut ws, is("rewound")).await;
    let rewound = events.last().unwrap();
    assert_eq!(rewound["user_message_id"], "u-latereal");
    assert_eq!(rewound["files_changed"], 2);
    assert_eq!(rewound["late"], true);
    assert!(events.iter().all(|e| e["type"] != "exited"), "{events:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_late_answer_that_cannot_rewind_is_not_told() {
    let (server, mut ws) = rewindable_short().await;
    send(&mut ws, rewind("u-latecant", false, true)).await;
    let events = read_until(&mut ws, is("error")).await;
    assert_eq!(events.last().unwrap()["code"], "rewind_timeout");
    wait_for_a_late_answer_that_must_not_come().await;
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    let events = read_until(&mut ws, is("rewind_preview")).await;
    assert!(
        events
            .iter()
            .all(|e| e["type"] != "rewound" && e["type"] != "error"),
        "{events:?}"
    );
    server.hub.stop_session(server.sid()).await;
}

// == POST /api/sessions/{id}/claude/start (docs/design.md §65) ===============

#[tokio::test]
async fn start_begins_a_conversation_and_keeps_its_events_for_a_later_connection() {
    let server = serve(Some("tok")).await;
    server.make_develop();
    let (code, body) = server.api_start(json!({"text":"do the thing"})).await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(
        body,
        json!({
            "claude_session_id": "fake-session",
            "model": "fake-model",
            "permission_mode": "default",
        })
    );
    // The defaults went to claude.
    let argv = server.recorded("argv");
    let args: Vec<&str> = argv.lines().collect();
    let at = |flag: &str| args.iter().position(|a| *a == flag).map(|i| args[i + 1]);
    assert_eq!(at("--model"), Some("opus"), "{argv}");
    assert_eq!(at("--permission-mode"), Some("auto"), "{argv}");
    assert_eq!(at("--effort"), Some("medium"), "{argv}");
    // The fake says `init` before it reads the message: wait for the line.
    tokio::time::timeout(TIMEOUT, async {
        while !server.recorded("stdin").contains("do the thing") {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the prompt reached claude");

    // A connection made afterwards gets what was kept.
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    let kinds: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(kinds[0], "started", "{kinds:?}");
    assert!(kinds.contains(&"user"), "{kinds:?}");
    let user = events.iter().find(|e| e["type"] == "user").unwrap();
    assert_eq!(user["text"], "do the thing");
    assert_eq!(events.last().unwrap()["running"], true);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn start_tells_an_attached_connection_and_takes_the_given_model_and_mode() {
    let server = serve(Some("tok")).await;
    server.make_develop();
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    let (code, body) = server
        .api_start(json!({"text":"hi","model":"sonnet","mode":"plan","effort":"xhigh"}))
        .await;
    assert_eq!(code, 200, "{body}");
    let argv = server.recorded("argv");
    assert!(argv.lines().any(|l| l == "sonnet"), "{argv}");
    assert!(argv.lines().any(|l| l == "plan"), "{argv}");
    assert!(argv.contains("--effort\nxhigh\n"), "{argv}");
    let events = read_until(&mut ws, is("result")).await;
    let kinds: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(kinds[0], "started", "{kinds:?}");
    // The REST start tells the attached connection the model, the mode and the
    // effort, as `claude` reports them only after the first message (`init`).
    assert_eq!(&kinds[1..4], ["model", "mode", "effort"], "{kinds:?}");
    assert_eq!(events[1]["model"], "sonnet");
    assert_eq!(events[2]["mode"], "plan");
    assert_eq!(events[3]["effort"], "xhigh");
    assert!(kinds.contains(&"user"), "{kinds:?}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_ws_start_tells_the_model_the_mode_and_the_effort_before_init() {
    let server = serve_with(Some("tok"), LATE_INIT_CLAUDE, Duration::from_secs(5)).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"plan","effort":"high"}),
    )
    .await;
    // `init` comes only after the first message, so these are all there is.
    let events = [
        next_event(&mut ws).await,
        next_event(&mut ws).await,
        next_event(&mut ws).await,
        next_event(&mut ws).await,
    ];
    let kinds: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["started", "model", "mode", "effort"]);
    assert_eq!(events[1]["model"], "opus");
    assert_eq!(events[2]["mode"], "plan");
    assert_eq!(events[3]["effort"], "high");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn start_waits_for_an_init_that_comes_after_the_message() {
    let server = serve_with(Some("tok"), LATE_INIT_CLAUDE, Duration::from_secs(5)).await;
    server.make_develop();
    let (code, body) = server.api_start(json!({"text":"hello"})).await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(body["claude_session_id"], "late");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn start_refuses_what_it_cannot_do() {
    let server = serve(Some("tok")).await;
    // Not a Develop session.
    let (code, body) = server.api_start(json!({"text":"x"})).await;
    assert_eq!((code, body["code"].clone()), (400, json!("not_develop")));
    server.make_develop();
    for (body, expected) in [
        (json!({"text":"  \n\t"}), "prompt_empty"),
        (
            json!({"text":"a".repeat(256 * 1024 + 1)}),
            "prompt_too_large",
        ),
    ] {
        let (code, answer) = server.api_start(body).await;
        assert_eq!((code, answer["code"].clone()), (400, json!(expected)));
    }
    for body in [
        json!({"text":"x","model":"--bad"}),
        json!({"text":"x","mode":"nope"}),
        json!({"text":"x","effort":"bogus"}),
    ] {
        let (code, _) = server.api_start(body).await;
        assert_eq!(code, 400);
    }
    let (code, _) = server
        .post(
            "/api/sessions/99999/claude/start",
            json!({"text":"x"}),
            true,
        )
        .await;
    assert_eq!(code, 404);
    assert_eq!(server.recorded("argv"), "", "nothing was started");

    // Already running (from the screen or an earlier call).
    let (code, _) = server.api_start(json!({"text":"first"})).await;
    assert_eq!(code, 200);
    let pid = server.pid();
    let (code, body) = server.api_start(json!({"text":"second"})).await;
    assert_eq!((code, body["code"].clone()), (409, json!("running")));
    assert!(process_alive(pid), "the running conversation was kept");
    assert!(!server.recorded("stdin").contains("second"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn start_needs_the_startup_token() {
    let server = serve(None).await;
    server.make_develop();
    let (code, body) = server.api_start(json!({"text":"x"})).await;
    assert_eq!((code, body["code"].clone()), (403, json!("token_required")));
    assert_eq!(server.recorded("argv"), "");
}

#[tokio::test]
async fn start_says_when_claude_ends_before_init() {
    let scripts = TempDir::new().unwrap();
    let command = write_script(scripts.path(), "claude", EXIT_BEFORE_INIT_CLAUDE);
    let server = serve_command(
        Some("tok"),
        command.to_str().unwrap(),
        Duration::from_secs(5),
        scripts,
    )
    .await;
    server.make_develop();
    let (code, body) = server.api_start(json!({"text":"x"})).await;
    assert_eq!((code, body["code"].clone()), (502, json!("claude_exited")));
    assert!(
        body["error"].as_str().unwrap().contains("not logged in"),
        "{body}"
    );
}

#[tokio::test]
async fn start_times_out_without_stopping_claude() {
    let scripts = TempDir::new().unwrap();
    let command = write_script(scripts.path(), "claude", SILENT_CLAUDE);
    let server = serve_command_full(
        Some("tok"),
        command.to_str().unwrap(),
        Duration::from_secs(5),
        scripts,
        None,
        None,
        Some(Duration::from_millis(500)),
        None,
    )
    .await;
    server.make_develop();
    let (code, body) = server.api_start(json!({"text":"x"})).await;
    assert_eq!((code, body["code"].clone()), (504, json!("claude_timeout")));
    assert!(process_alive(server.pid()), "claude keeps running");
    assert_eq!(server.develop_claude().await, json!("busy"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn background_tasks_keep_develop_status_busy_after_the_turn_ends() {
    let server = serve(Some("tok")).await;
    server.make_develop();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;

    send(&mut ws, json!({"type":"send","text":"addtask"})).await;
    let events = read_until(&mut ws, is("result")).await;
    // Not told to the web.
    assert!(
        events
            .iter()
            .all(|e| e["type"] != "background_tasks_changed"),
        "{events:?}"
    );
    // The turn is over, a task is not.
    assert!(
        !server.hub.busy(server.sid()),
        "the turn's busy is unchanged"
    );
    assert_eq!(
        server.hub.activity(server.sid(), server.chat()),
        Some(ChatActivity::Busy)
    );
    assert_eq!(server.develop_claude().await, json!("busy"));

    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn develop_status_goes_back_to_idle_when_the_tasks_end_and_resets_with_the_process() {
    let server = serve(Some("tok")).await;
    server.make_develop();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"addtask"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(server.develop_claude().await, json!("busy"));

    // `cleartask` answers with `tasks: []` and nothing else (no `result`),
    // so the turn stays open; end it with an interrupt.
    send(&mut ws, json!({"type":"send","text":"cleartask"})).await;
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is("result")).await;
    let mut claude = server.develop_claude().await;
    for _ in 0..100 {
        if claude == json!("idle") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        claude = server.develop_claude().await;
    }
    assert_eq!(claude, json!("idle"));

    // Tasks left over when the process ends are not counted for the next one.
    send(&mut ws, json!({"type":"send","text":"addtask"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(server.develop_claude().await, json!("busy"));
    send(&mut ws, json!({"type":"stop"})).await;
    read_until(&mut ws, is("exited")).await;
    assert_eq!(server.develop_claude().await, Value::Null);
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    assert_eq!(server.develop_claude().await, json!("idle"));
    server.hub.stop_session(server.sid()).await;
}

/// Waits until the fake `claude` has started (it wrote its pid).
async fn claude_started(server: &Server) {
    tokio::time::timeout(TIMEOUT, async {
        while server.recorded("pid").trim().is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("claude started");
}

#[tokio::test]
async fn a_conversation_that_takes_the_place_while_start_waits_is_replaced() {
    let server = serve_with(Some("tok"), SLOW_INIT_CLAUDE, Duration::from_secs(5)).await;
    server.make_develop();
    let mut ws = server.connect().await;
    let api = server.api_start(json!({"text":"first"}));
    let other = async {
        claude_started(&server).await;
        start(&mut ws).await;
    };
    let ((code, body), ()) = tokio::join!(api, other);
    assert_eq!(
        (code, body["code"].clone()),
        (409, json!("replaced")),
        "{body}"
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_session_stopped_while_start_waits_is_gone_at_once() {
    let server = serve_with(Some("tok"), SLOW_INIT_CLAUDE, Duration::from_secs(5)).await;
    server.make_develop();
    let api = async {
        let began = std::time::Instant::now();
        let answer = server.api_start(json!({"text":"first"})).await;
        (answer, began.elapsed())
    };
    let stop = async {
        claude_started(&server).await;
        server.hub.stop_session(server.sid()).await;
    };
    let (((code, body), elapsed), ()) = tokio::join!(api, stop);
    assert_eq!(
        (code, body["code"].clone()),
        (409, json!("session_gone")),
        "{body}"
    );
    assert!(elapsed < Duration::from_secs(10), "{elapsed:?}");
}

/// Says `init` two seconds after the first message, and ends a second after
/// its stdin was closed.
const SLOW_STOP_CLAUDE: &str = r##"
IFS= read -r line
sleep 2
printf '%s\n' '{"type":"system","subtype":"init","session_id":"slow-stop","model":"m","permissionMode":"default","cwd":"/x"}'
while IFS= read -r line; do :; done
sleep 1
"##;

#[tokio::test]
async fn start_is_refused_until_a_stop_has_told_exited_and_then_goes_through() {
    let server = serve_with(Some("tok"), SLOW_STOP_CLAUDE, Duration::from_secs(5)).await;
    server.make_develop();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"first"})).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"stop"})).await;
    // The process ends a second after the stop. Until `exited` is told, the
    // chat is not free (that `exited` would end a new conversation in the
    // web): 409 `running`, the same before and after the process is taken.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let (code, body) = server.api_start(json!({"text":"early"})).await;
    assert_eq!(
        (code, body["code"].clone()),
        (409, json!("running")),
        "{body}"
    );
    read_until(&mut ws, is("exited")).await;
    let (code, body) = server.api_start(json!({"text":"again"})).await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(body["claude_session_id"], "slow-stop");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_connection_that_takes_the_chat_during_a_stop_is_told_forgotten_not_its_answer() {
    let server = serve_with(Some("tok"), SLOW_STOP_CLAUDE, Duration::from_secs(5)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"first"})).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"stop"})).await;
    // The process ends a second after the stop; meanwhile another connection
    // takes the chat and is replayed the conversation being stopped.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut other = server.connect().await;
    let replay = read_until(&mut other, is("replayed")).await;
    assert_eq!(replay.last().unwrap()["session_id"], "slow-stop");
    // The stop was not this connection's: no `exited` or `stopped` (they
    // would be taken for the answer to a stop of its own), only `forgotten`.
    let events = read_until(&mut other, is("forgotten")).await;
    assert_eq!(kinds(&events), ["forgotten"], "{events:?}");
    // Its own stop is answered as usual.
    send(&mut other, json!({"type":"stop"})).await;
    assert_eq!(next_event(&mut other).await["type"], "stopped");
    server.hub.stop_session(server.sid()).await;
}

/// Says `init` at once and ends a second after its stdin was closed.
const SLOW_END_CLAUDE: &str = r##"
printf '%s\n' '{"type":"system","subtype":"init","session_id":"slow-end","model":"m","permissionMode":"default","cwd":"/x"}'
while IFS= read -r line; do :; done
sleep 1
"##;

#[tokio::test]
async fn a_refused_start_leaves_the_replacing_of_a_connections_start_alone() {
    let server = serve_with(Some("tok"), SLOW_END_CLAUDE, Duration::from_secs(5)).await;
    server.make_develop();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    // A new conversation waits a second for the old process to end.
    start(&mut ws).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    for _ in 0..2 {
        let (code, body) = server.api_start(json!({"text":"refused-api-prompt"})).await;
        assert_eq!(
            (code, body["code"].clone()),
            (409, json!("running")),
            "{body}"
        );
    }
    // The connection's start wins.
    let events = read_until(&mut ws, is("init")).await;
    assert!(events.iter().any(|e| e["type"] == "started"));
    assert!(!server.recorded("stdin").contains("refused-api-prompt"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_prompt_limit_is_256_kib_of_bytes() {
    let server = serve(Some("tok")).await;
    server.make_develop();
    let (code, body) = server
        .api_start(json!({"text":"a".repeat(256 * 1024 + 1)}))
        .await;
    assert_eq!(
        (code, body["code"].clone()),
        (400, json!("prompt_too_large"))
    );
    // Bytes, not characters: 87382 three-byte characters are 262146 bytes.
    let (code, body) = server.api_start(json!({"text":"あ".repeat(87_382)})).await;
    assert_eq!(
        (code, body["code"].clone()),
        (400, json!("prompt_too_large"))
    );
    let (code, body) = server
        .api_start(json!({"text":"a".repeat(256 * 1024)}))
        .await;
    assert_eq!(code, 200, "{body}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn start_refuses_unknown_keys_and_a_missing_worktree() {
    let server = serve(Some("tok")).await;
    server.make_develop();
    let (code, _) = server.api_start(json!({"text":"x","extra":1})).await;
    assert_eq!(code, 400);
    let (code, body) = server.api_start(json!({"text":"x","mode":"nope"})).await;
    assert_eq!((code, body["error"].is_string()), (400, true));
    std::fs::remove_dir_all(&server.worktree).unwrap();
    let (code, _) = server.api_start(json!({"text":"x"})).await;
    assert_eq!(code, 409);
    assert_eq!(server.recorded("argv"), "");
}

// == Several chats per session (docs/design.md §59, Issue #1123) ============

impl Server {
    fn chat_uri(&self, chat: Option<i64>) -> String {
        let chat = chat.map(|c| format!("&chat={c}")).unwrap_or_default();
        format!(
            "ws://127.0.0.1:{}/api/sessions/{}/claude?token=tok{chat}",
            self.port, self.session_id
        )
    }

    async fn try_connect_chat(
        &self,
        chat: Option<i64>,
    ) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
        let mut request = self.chat_uri(chat).into_client_request().unwrap();
        request.headers_mut().insert(
            "Origin",
            format!("http://127.0.0.1:{}", self.port).parse().unwrap(),
        );
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(ws, _)| ws)
    }

    async fn connect_chat(&self, chat: ChatId) -> Ws {
        self.try_connect_chat(Some(chat.0))
            .await
            .expect("connect to the chat")
    }

    /// The close frame a connection to `chat` ends with: the upgrade is accepted
    /// and then closed with 1011, not refused with an HTTP status (the web would
    /// retry a refused upgrade for ever).
    async fn chat_refused(&self, chat: i64) -> (u16, String) {
        let mut ws = self
            .try_connect_chat(Some(chat))
            .await
            .expect("the upgrade is accepted");
        let frame = tokio::time::timeout(TIMEOUT, async {
            loop {
                if let Some(Ok(Message::Close(Some(frame)))) = ws.next().await {
                    return frame;
                }
            }
        })
        .await
        .expect("closed");
        (u16::from(frame.code), frame.reason.to_string())
    }

    /// Adds a chat through the API.
    async fn add_chat(&self) -> ChatId {
        let (code, body) = self
            .http(
                "POST",
                &format!("/api/sessions/{}/claude/chats", self.session_id),
                true,
            )
            .await;
        assert_eq!(code, 200, "{body}");
        ChatId(body["chat_id"].as_i64().unwrap())
    }

    fn record(&self, chat: ChatId) -> Option<serpiff_core::store::ClaudeChatRecord> {
        self.service.store().get_claude_chat(chat).unwrap()
    }

    /// A session of the same repository that is not this one.
    fn other_session(&self) -> SessionId {
        let store = self.service.store();
        let repo = store.get_session(self.sid()).unwrap().unwrap().repo_id;
        let sha: serpiff_core::git::Sha = "a".repeat(40).parse().unwrap();
        store
            .insert_session(&serpiff_core::store::NewSession {
                repo_id: repo,
                kind: SessionKind::PullRequest { number: 99 },
                title: None,
                base_ref: "origin/main".to_string(),
                head_sha: sha.clone(),
                merge_base_sha: sha,
                worktree_path: self.worktree.join("elsewhere"),
                worktree_mode: serpiff_core::store::WorktreeMode::External,
            })
            .unwrap()
    }
}

#[tokio::test]
async fn two_chats_run_their_own_processes_and_do_not_close_each_other() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    let first = server.chat();
    let second = server.add_chat().await;
    assert_ne!(first, second);

    let mut a = server.connect_chat(first).await;
    let mut b = server.connect_chat(second).await;
    start(&mut a).await;
    read_until(&mut a, is("init")).await;
    start(&mut b).await;
    read_until(&mut b, is("init")).await;
    // One process each.
    let pids = server.hub.own_pids();
    assert_eq!(pids.len(), 2, "{pids:?}");
    assert_eq!(server.hub.activity(sid, first), Some(ChatActivity::Idle));
    assert_eq!(server.hub.activity(sid, second), Some(ChatActivity::Idle));

    // Both answer: neither connection was taken over by the other.
    send(&mut a, json!({"type":"send","text":"hello a"})).await;
    read_until(&mut a, is("result")).await;
    send(&mut b, json!({"type":"send","text":"hello b"})).await;
    read_until(&mut b, is("result")).await;

    // A second connection to the first chat closes only the first one.
    let mut a2 = server.connect_chat(first).await;
    assert_eq!(close_code(&mut a).await, Some(4001));
    let events = read_until(&mut a2, is("replayed")).await;
    assert_eq!(events.last().unwrap()["running"], true);
    send(&mut b, json!({"type":"send","text":"again"})).await;
    read_until(&mut b, is("result")).await;

    // The session's busy follows any of its chats.
    assert!(!server.hub.busy(sid));
    send(&mut b, json!({"type":"send","text":"hang"})).await;
    read_until(&mut b, is("user")).await;
    assert!(server.hub.busy(sid));
    assert_eq!(server.hub.activity(sid, first), Some(ChatActivity::Idle));
    assert_eq!(server.hub.activity(sid, second), Some(ChatActivity::Busy));

    // Stopping the session stops every chat's process.
    server.hub.stop_session(sid).await;
    for pid in pids {
        wait_until_dead(pid).await;
    }
    assert!(server.hub.own_pids().is_empty());
    assert_eq!(close_code(&mut a2).await, Some(1001));
    assert_eq!(close_code(&mut b).await, Some(1001));
}

#[tokio::test]
async fn discarding_a_session_stops_all_its_chats() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    let first = server.chat();
    let second = server.add_chat().await;
    let mut a = server.connect_chat(first).await;
    let mut b = server.connect_chat(second).await;
    start(&mut a).await;
    read_until(&mut a, is("init")).await;
    start(&mut b).await;
    read_until(&mut b, is("init")).await;
    let pids = server.hub.own_pids();
    assert_eq!(pids.len(), 2);

    server.hub.discard_session(sid).await;
    for pid in pids {
        wait_until_dead(pid).await;
    }
    // Released, as for a session that lost its worktree.
    assert_eq!(close_code(&mut a).await, Some(1011));
    assert_eq!(close_code(&mut b).await, Some(1011));
}

#[tokio::test]
async fn a_connection_without_chat_gets_the_default_chat_and_makes_it() {
    let server = serve(Some("tok")).await;
    let store = server.service.store();
    assert!(store.list_claude_chats(server.sid()).unwrap().is_empty());

    let mut a = server.try_connect_chat(None).await.expect("connect");
    read_until(&mut a, is("replayed")).await;
    let chats = store.list_claude_chats(server.sid()).unwrap();
    assert_eq!(chats.len(), 1);
    let default = chats[0].id;

    // A later chat is not the default: the smallest id stays.
    let second = server.add_chat().await;
    assert!(second > default);
    let mut b = server.try_connect_chat(None).await.expect("connect");
    // It took the default chat over (4001) and made no new chat.
    assert_eq!(close_code(&mut a).await, Some(4001));
    read_until(&mut b, is("replayed")).await;
    assert_eq!(store.list_claude_chats(server.sid()).unwrap().len(), 2);
}

#[tokio::test]
async fn a_chat_that_is_not_the_sessions_is_closed_with_1011() {
    let server = serve(Some("tok")).await;
    let other = server.other_session();
    let foreign = server.service.store().insert_claude_chat(other).unwrap();
    // Another session's chat and one that is not there: 1011, which the web does not retry.
    let closed = (1011, "The chat was closed".to_string());
    assert_eq!(server.chat_refused(foreign.0).await, closed);
    assert_eq!(server.chat_refused(987_654).await, closed);
    // The chat is not made by being asked for.
    assert!(
        server
            .service
            .store()
            .list_claude_chats(server.sid())
            .unwrap()
            .is_empty()
    );
    // A chat that was closed is the same.
    let gone = server.add_chat().await;
    let (code, _) = server
        .http(
            "DELETE",
            &format!(
                "/api/sessions/{}/claude/chats/{}",
                server.session_id, gone.0
            ),
            true,
        )
        .await;
    assert_eq!(code, 204);
    assert_eq!(server.chat_refused(gone.0).await, closed);
}

#[tokio::test]
async fn chats_are_added_and_closed_through_the_api() {
    let server = serve(Some("tok")).await;
    let sid = server.sid();
    let first = server.chat();
    let chats_uri = format!("/api/sessions/{}/claude/chats", server.session_id);

    // It needs the startup token, as the WebSocket does.
    let (code, _) = server.http("POST", &chats_uri, false).await;
    assert_eq!(code, 401);

    let second = server.add_chat().await;
    let uri = |chat: ChatId| format!("{chats_uri}/{}", chat.0);
    let mut b = server.connect_chat(second).await;
    start(&mut b).await;
    read_until(&mut b, is("init")).await;
    let pids = server.hub.own_pids();
    assert_eq!(pids.len(), 1);

    // Another session's chat is not found through this one.
    let other = server.other_session();
    let foreign = server.service.store().insert_claude_chat(other).unwrap();
    let (code, _) = server.http("DELETE", &uri(foreign), true).await;
    assert_eq!(code, 404);
    assert!(server.record(foreign).is_some());

    // Closing a chat stops its process and removes its row.
    let (code, _) = server.http("DELETE", &uri(second), true).await;
    assert_eq!(code, 204);
    for pid in pids {
        wait_until_dead(pid).await;
    }
    assert!(server.record(second).is_none());
    // Not retried by the web by itself.
    let closed = tokio::time::timeout(TIMEOUT, async {
        loop {
            if let Some(Ok(Message::Close(Some(frame)))) = b.next().await {
                return frame;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(u16::from(closed.code), 1011);
    assert_eq!(closed.reason.as_str(), "The chat was closed");
    assert_eq!(server.hub.activity(sid, second), None);
    let (code, _) = server.http("DELETE", &uri(second), true).await;
    assert_eq!(code, 404);

    // The last chat stays; only its conversation ends. With no process, a
    // connected chat is told `forgotten`.
    server
        .service
        .store()
        .set_claude_chat_title(first, Some("fix it"))
        .unwrap();
    let mut a = server.connect_chat(first).await;
    read_until(&mut a, is("replayed")).await;
    let (code, _) = server.http("DELETE", &uri(first), true).await;
    assert_eq!(code, 204);
    assert_eq!(
        kinds(&read_until(&mut a, is("forgotten")).await),
        ["forgotten"]
    );
    assert_eq!(server.record(first).unwrap().title, None);

    // With a process: it is stopped, and the row's conversation is emptied.
    start(&mut a).await;
    read_until(&mut a, is("init")).await;
    let pids = server.hub.own_pids();
    assert_eq!(pids.len(), 1);
    let (code, _) = server.http("DELETE", &uri(first), true).await;
    assert_eq!(code, 204);
    for pid in pids {
        wait_until_dead(pid).await;
    }
    let events = read_until(&mut a, is("forgotten")).await;
    assert!(
        events
            .iter()
            .all(|e| e["type"] != "stopped" && e["type"] != "exited"),
        "{events:?}"
    );
    let row = server.record(first).unwrap();
    assert_eq!((row.claude_session_id, row.title), (None, None));
    assert!(server.hub.activity(sid, first).is_none());
    // The chat is still there: a new conversation can start.
    start(&mut a).await;
    read_until(&mut a, is("init")).await;
    let (code, _) = server.http("DELETE", &uri(first), true).await;
    assert_eq!(code, 204);
    read_until(&mut a, is("forgotten")).await;
    assert!(server.record(first).is_some());
}

#[tokio::test]
async fn closing_the_last_chat_the_hub_does_not_have_empties_its_row() {
    let server = serve(Some("tok")).await;
    let only = server
        .service
        .store()
        .insert_claude_chat(server.other_session())
        .unwrap();
    let other = server
        .service
        .store()
        .get_claude_chat(only)
        .unwrap()
        .unwrap()
        .session_id()
        .unwrap();
    server
        .service
        .store()
        .set_claude_chat_session_id(only, Some("abc"))
        .unwrap();
    server
        .service
        .store()
        .set_claude_chat_title(only, Some("fix it"))
        .unwrap();
    let uri = format!("/api/sessions/{}/claude/chats/{}", other.0, only.0);
    let (code, _) = server.http("DELETE", &uri, true).await;
    assert_eq!(code, 204);
    let row = server.record(only).unwrap();
    assert_eq!((row.claude_session_id, row.title), (None, None));
}

/// What a new connection to `chat` is replayed up to `replayed`.
async fn replay_of(server: &Server, chat: ChatId) -> (Ws, Vec<Value>) {
    let mut ws = server.connect_chat(chat).await;
    let events = read_until(&mut ws, is("replayed")).await;
    (ws, events)
}

#[tokio::test]
async fn ending_the_last_chat_after_a_restart_forgets_the_conversation_for_good() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "first words");
    let chat = server.chat();
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some("sess-1"))
        .unwrap();
    let uri = format!(
        "/api/sessions/{}/claude/chats/{}",
        server.session_id, chat.0
    );

    // Not a race: the spec of ending a chat the hub does not have yet (only
    // its row is emptied, and nothing of it comes back when connecting).
    let (code, _) = server.http("DELETE", &uri, true).await;
    assert_eq!(code, 204);
    let row = server.record(chat).unwrap();
    assert_eq!(
        (row.claude_session_id.clone(), row.title.clone()),
        (None, None)
    );
    let (ws, events) = replay_of(&server, chat).await;
    assert!(
        events
            .iter()
            .all(|e| e["type"] != "history" && e["type"] != "started"),
        "{events:?}"
    );
    drop(ws);

    // The chat was restored by a connection but has no process.
    store
        .set_claude_chat_session_id(chat, Some("sess-1"))
        .unwrap();
    server.hub.stop_session(server.sid()).await;
    server.hub.allow_session(server.sid());
    let (mut ws, events) = replay_of(&server, chat).await;
    assert!(events.iter().any(|e| e["type"] == "started"), "{events:?}");
    let (code, _) = server.http("DELETE", &uri, true).await;
    assert_eq!(code, 204);
    read_until(&mut ws, is("forgotten")).await;
    let row = server.record(chat).unwrap();
    assert_eq!((row.claude_session_id, row.title), (None, None));
    let (_ws, events) = replay_of(&server, chat).await;
    assert!(
        events
            .iter()
            .all(|e| e["type"] != "history" && e["type"] != "started"),
        "{events:?}"
    );
}

#[tokio::test]
async fn closing_the_last_chat_does_not_overtake_a_start_replacing_its_process() {
    let server = serve_with(Some("tok"), SLOW_END_CLAUDE, Duration::from_secs(5)).await;
    server.make_develop();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    // A new conversation waits a second for the old process to end.
    start(&mut ws).await;
    tokio::time::timeout(TIMEOUT, async {
        while !server.hub.is_replacing(server.sid(), server.chat()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the start is replacing the old process");
    let uri = format!(
        "/api/sessions/{}/claude/chats/{}",
        server.session_id,
        server.chat().0
    );
    let (code, _) = server.http("DELETE", &uri, true).await;
    assert_eq!(code, 204);
    // The start wins: its `started` and `init` come, and no `forgotten`
    // (the web would ignore it while starting and wait for ever otherwise).
    let events = read_until(&mut ws, is("init")).await;
    assert!(events.iter().any(|e| e["type"] == "started"), "{events:?}");
    assert!(
        events.iter().all(|e| e["type"] != "forgotten"),
        "{events:?}"
    );
    assert!(server.hub.activity(server.sid(), server.chat()).is_some());
    server.hub.stop_session(server.sid()).await;
}

/// Like `SLOW_END_CLAUDE`, but ends three seconds after its stdin was
/// closed, so a loaded machine still has the time to take the chat meanwhile.
const SLOWER_END_CLAUDE: &str = r##"
printf '%s\n' '{"type":"system","subtype":"init","session_id":"slow-end","model":"m","permissionMode":"default","cwd":"/x"}'
while IFS= read -r line; do :; done
sleep 3
"##;

/// A close while a `start` replaces the process leaves the ending to that
/// `start`; another connection takes the chat meanwhile, so the `start` is
/// overtaken and must end the conversation itself (Issue #1245).
async fn closing_then_being_overtaken_forgets_the_conversation(second_start: Value) {
    let server = serve_with(Some("tok"), SLOWER_END_CLAUDE, Duration::from_secs(5)).await;
    server.make_develop();
    let chat = server.chat();
    let mut first = server.connect().await;
    start(&mut first).await;
    read_until(&mut first, is("init")).await;
    wait_for("the session id", || {
        server.record(chat).unwrap().claude_session_id.is_some()
    })
    .await;
    // The second `start` waits a second for the old process to end.
    send(&mut first, second_start).await;
    tokio::time::timeout(TIMEOUT, async {
        while !server.hub.is_replacing(server.sid(), chat) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the start is replacing the old process");
    let uri = format!(
        "/api/sessions/{}/claude/chats/{}",
        server.session_id, chat.0
    );
    let (code, _) = server.http("DELETE", &uri, true).await;
    assert_eq!(code, 204);
    // Another connection takes the chat before the wait is over.
    assert!(server.hub.is_replacing(server.sid(), chat));
    let mut second = server.connect().await;
    assert_eq!(close_code(&mut first).await, Some(4001));
    read_until(&mut second, is("forgotten")).await;
    wait_for("the row to be emptied", || {
        let row = server.record(chat).unwrap();
        row.claude_session_id.is_none() && row.title.is_none()
    })
    .await;
    // And it stays so: the guard of the resume writes what the chat has now.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let row = server.record(chat).unwrap();
    assert_eq!((row.claude_session_id, row.title), (None, None));
    drop(second);
    let (_ws, events) = replay_of(&server, chat).await;
    assert!(
        events
            .iter()
            .all(|e| e["type"] != "history" && e["type"] != "started"),
        "{events:?}"
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn closing_the_last_chat_during_a_replacing_start_forgets_it_when_the_start_is_overtaken() {
    closing_then_being_overtaken_forgets_the_conversation(
        json!({"type":"start","model":"opus","mode":"default"}),
    )
    .await;
}

#[tokio::test]
async fn closing_the_last_chat_during_a_replacing_resume_does_not_write_the_old_session_back() {
    closing_then_being_overtaken_forgets_the_conversation(
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}}),
    )
    .await;
}

#[tokio::test]
async fn adding_a_chat_to_a_session_with_no_chat_makes_the_default_first() {
    let server = serve(Some("tok")).await;
    // No chat row yet (a worktree nobody opened a chat in).
    assert!(
        server
            .service
            .store()
            .list_claude_chats(server.sid())
            .unwrap()
            .is_empty()
    );
    let added = server.add_chat().await;
    let chats = server
        .service
        .store()
        .list_claude_chats(server.sid())
        .unwrap();
    assert_eq!(chats.len(), 2);
    // The one made first is the default; what the POST returned is not.
    assert_ne!(chats[0].id, added);
    assert_eq!(chats[1].id, added);
    assert_eq!(server.chat(), chats[0].id);
}

#[tokio::test]
async fn adding_a_chat_needs_a_startup_token_on_the_server() {
    let server = serve(None).await;
    let (code, body) = server
        .http(
            "POST",
            &format!("/api/sessions/{}/claude/chats", server.session_id),
            false,
        )
        .await;
    assert_eq!(code, 403);
    assert_eq!(body["code"], "token_required");
}

#[tokio::test]
async fn a_skill_names_the_chat_at_the_result() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    // What Claude Code writes for `/issue-flow 1171`: the command line, then
    // the skill's text.
    server.write_transcript_lines(
        "fake-session",
        &[
            json!({"type":"user","message":{"role":"user","content":"<command-message>issue-flow</command-message>\n<command-name>/issue-flow</command-name>\n<command-args>1171</command-args>"}}),
            json!({"type":"user","isMeta":true,"message":{"role":"user","content":[{"type":"text","text":"Base directory for this skill: /x"}]}}),
        ],
    );
    send(
        &mut ws,
        json!({"type":"send","text":"/issue-flow 1171 hang"}),
    )
    .await;
    // Only the transcript tells a skill, but the command's label is the
    // chat's provisional name while it runs (no `result` yet: `hang`).
    wait_for("the provisional name", || {
        server.record(chat).unwrap().title.as_deref() == Some("/issue-flow 1171 hang")
    })
    .await;
    // The `result` of the next message names it from the transcript.
    send(&mut ws, json!({"type":"send","text":"next"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("the skill to name the chat", || {
        server.record(chat).unwrap().title.as_deref() == Some("/issue-flow 1171")
    })
    .await;
}

#[tokio::test]
async fn a_built_in_command_does_not_name_the_chat() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let built_in = [
        json!({"type":"user","message":{"role":"user","content":"<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>sonnet</command-args>"}}),
        json!({"type":"user","message":{"role":"user","content":"<local-command-stdout>Set model to sonnet</local-command-stdout>"}}),
    ];
    server.write_transcript_lines("fake-session", &built_in);
    // The command's turn does not end (`hang`: no `result`).
    send(&mut ws, json!({"type":"send","text":"/model sonnet hang"})).await;
    // The command's label is the provisional name while it runs.
    wait_for("the provisional name", || {
        server.record(chat).unwrap().title.as_deref() == Some("/model sonnet hang")
    })
    .await;
    // A message sent meanwhile is not in the transcript when its `result`
    // comes: nothing names the chat from it, and it does not name itself.
    send(&mut ws, json!({"type":"send","text":"hello there"})).await;
    read_until(&mut ws, is("result")).await;
    // The transcript has no name: the provisional one is taken back.
    wait_for("the provisional name to be taken back", || {
        server.record(chat).unwrap().title.is_none()
    })
    .await;
    // Once it is in the transcript, the next `result` names the chat from it
    // (neither the message sent then nor the one remembered as a fallback:
    // the transcript was read, it had only no name yet).
    let mut lines = built_in.to_vec();
    lines.push(json!({"type":"user","message":{"role":"user","content":"hello from transcript"}}));
    server.write_transcript_lines("fake-session", &lines);
    send(&mut ws, json!({"type":"send","text":"next"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("the result to name the chat from the transcript", || {
        server.record(chat).unwrap().title.as_deref() == Some("hello from transcript")
    })
    .await;
}

#[tokio::test]
async fn a_new_conversation_ends_the_wait_for_a_name_from_the_transcript() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    server.write_transcript_lines(
        "fake-session",
        &[
            json!({"type":"user","message":{"role":"user","content":"<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>sonnet</command-args>"}}),
            json!({"type":"user","message":{"role":"user","content":"<local-command-stdout>Set model to sonnet</local-command-stdout>"}}),
        ],
    );
    send(&mut ws, json!({"type":"send","text":"/model sonnet hang"})).await;
    wait_for("the provisional name", || {
        server.record(chat).unwrap().title.as_deref() == Some("/model sonnet hang")
    })
    .await;
    // Ends the same turn with a `result`.
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("the provisional name to be taken back", || {
        server.record(chat).unwrap().title.is_none()
    })
    .await;
    // A new conversation: the wait is over, so the message names the chat
    // itself, with no `result` (`hang`) and no transcript of it.
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang fresh question"})).await;
    wait_for("the message to name the chat", || {
        server.record(chat).unwrap().title.as_deref() == Some("hang fresh question")
    })
    .await;
}

#[tokio::test]
async fn with_no_transcript_the_typed_message_names_the_chat_at_a_result() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    // `hang`: no `result` comes for these two, so only `deliver` could name
    // the chat, and a message typed while the command's name is waited for
    // does not.
    send(&mut ws, json!({"type":"send","text":"/compact hang"})).await;
    send(
        &mut ws,
        json!({"type":"send","text":"after   the command hang"}),
    )
    .await;
    // Only the command's label (provisional) is the name: the message after
    // it does not replace it (it only waits as the fallback).
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        server.record(chat).unwrap().title.as_deref(),
        Some("/compact hang")
    );
    // At the next `result` no transcript is found, so the first message typed
    // (as remembered) names it.
    send(&mut ws, json!({"type":"send","text":"another"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("the typed message to name the chat", || {
        server.record(chat).unwrap().title.as_deref() == Some("after the command hang")
    })
    .await;
}

#[tokio::test]
async fn with_no_transcript_and_no_fallback_the_provisional_name_is_taken_back() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"/compact hang"})).await;
    wait_for("the provisional name", || {
        server.record(chat).unwrap().title.as_deref() == Some("/compact hang")
    })
    .await;
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is("result")).await;
    // Nothing to name it from: the provisional name goes, and the wait goes on.
    wait_for("the provisional name to be taken back", || {
        server.record(chat).unwrap().title.is_none()
    })
    .await;
    // The wait goes on: the next message is the fallback at its `result`.
    send(&mut ws, json!({"type":"send","text":"plain question"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("the next message to name the chat", || {
        server.record(chat).unwrap().title.as_deref() == Some("plain question")
    })
    .await;
}

#[tokio::test]
async fn the_conversation_and_the_name_are_saved() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    // `init` told the conversation's id; nothing named the chat yet.
    let record = server.record(chat).unwrap();
    assert_eq!(record.claude_session_id.as_deref(), Some("fake-session"));
    assert_eq!(record.title, None);

    // The first message names it (whitespace runs as one space, 80 characters).
    let long = format!("  {}  {}", "x".repeat(60), "y".repeat(60));
    send(&mut ws, json!({"type":"send","text":long})).await;
    read_until(&mut ws, is("result")).await;
    let expected: String = format!("{} {}", "x".repeat(60), "y".repeat(60))
        .chars()
        .take(80)
        .collect();
    assert_eq!(
        server.record(chat).unwrap().title.as_deref(),
        Some(expected.as_str())
    );
    // Later messages leave it.
    send(&mut ws, json!({"type":"send","text":"second"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(
        server.record(chat).unwrap().title.as_deref(),
        Some(expected.as_str())
    );

    // A stop with a process ends the conversation too (Issue #1174): the row's
    // id and name are emptied once `exited` is told.
    send(&mut ws, json!({"type":"stop"})).await;
    read_until(&mut ws, is("exited")).await;
    wait_for("the conversation to be forgotten", || {
        server.record(chat).unwrap().claude_session_id.is_none()
    })
    .await;
    assert_eq!(server.record(chat).unwrap().title, None);

    // A stop with no process leaves it empty.
    send(&mut ws, json!({"type":"stop"})).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(server.record(chat).unwrap().claude_session_id, None);
    assert_eq!(server.record(chat).unwrap().title, None);
}

#[tokio::test]
async fn resuming_and_branching_name_the_chat_after_the_conversation() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "earlier question");
    let first = server.chat();
    let second = server.add_chat().await;

    // A resume knows its conversation at once; the name is its first prompt.
    let mut a = server.connect_chat(first).await;
    send(
        &mut a,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}}),
    )
    .await;
    read_until(&mut a, is("history")).await;
    let record = server.record(first).unwrap();
    assert_eq!(record.claude_session_id.as_deref(), Some("sess-1"));
    assert_eq!(record.title.as_deref(), Some("earlier question"));
    // The conversation `init` reports (the fake says another id) replaces it.
    send(&mut a, json!({"type":"send","text":"go on"})).await;
    read_until(&mut a, is("init")).await;
    assert_eq!(
        server.record(first).unwrap().claude_session_id.as_deref(),
        Some("fake-session")
    );
    // The name stays the conversation's, not the new message.
    assert_eq!(
        server.record(first).unwrap().title.as_deref(),
        Some("earlier question")
    );

    // A branch has no conversation of its own until `init`.
    let mut b = server.connect_chat(second).await;
    send(
        &mut b,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":true}}),
    )
    .await;
    read_until(&mut b, is("history")).await;
    let record = server.record(second).unwrap();
    assert_eq!(record.claude_session_id, None);
    assert_eq!(record.title.as_deref(), Some("earlier question"));

    // A new conversation has no name until its first message.
    send(&mut b, json!({"type":"stop"})).await;
    send(&mut b, json!({"type":"stop"})).await;
    send(
        &mut b,
        json!({"type":"start","model":"opus","mode":"default"}),
    )
    .await;
    wait_for("the name to be dropped", || {
        server.record(second).unwrap().title.is_none()
    })
    .await;
}

#[tokio::test]
async fn a_chat_the_hub_does_not_have_gets_its_conversation_back() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "earlier question");
    // What a restart leaves: the row remembers the conversation, the hub has
    // nothing.
    let chat = server.chat();
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some("sess-1"))
        .unwrap();
    store
        .set_claude_chat_title(chat, Some("earlier question"))
        .unwrap();

    let mut ws = server.connect_chat(chat).await;
    let events = read_until(&mut ws, is("replayed")).await;
    let kinds: Vec<_> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, vec!["started", "history", "replayed"], "{events:?}");
    assert_eq!(events[0]["resume"]["session_id"], "sess-1");
    assert_eq!(events[0]["resume"]["fork"], false);
    let history = events[1]["events"].as_array().unwrap();
    assert_eq!(history[0]["text"], "earlier question");
    // No process: the web resumes it with its next message.
    let replayed = events.last().unwrap();
    assert_eq!(replayed["running"], false);
    assert_eq!(replayed["session_id"], "sess-1");
    assert!(server.hub.own_pids().is_empty());
    // The name is already there, so a message does not rename it.
    send(&mut ws, json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}})).await;
    read_until(&mut ws, is("history")).await;
    // The process continues the remembered conversation.
    wait_for("the process to start", || {
        !server.recorded("argv").is_empty()
    })
    .await;
    let argv = server.recorded("argv");
    let args: Vec<&str> = argv.lines().collect();
    let at = args.iter().position(|a| *a == "--resume").expect(&argv);
    assert_eq!(args[at + 1], "sess-1");
    assert!(!args.contains(&"--fork-session"), "{argv}");
    send(&mut ws, json!({"type":"send","text":"other words"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(
        server.record(chat).unwrap().title.as_deref(),
        Some("earlier question")
    );
}

#[tokio::test]
async fn a_restored_chat_without_a_name_is_named_from_its_transcript() {
    let server = serve(Some("tok")).await;
    server.write_transcript_lines(
        "sess-1",
        &[
            json!({"type":"user","message":{"role":"user","content":"<command-message>issue-flow</command-message>\n<command-name>/issue-flow</command-name>\n<command-args>1183</command-args>"}}),
            json!({"type":"user","isMeta":true,"message":{"role":"user","content":[{"type":"text","text":"Base directory for this skill: /x"}]}}),
        ],
    );
    let chat = server.chat();
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some("sess-1"))
        .unwrap();
    let mut ws = server.connect_chat(chat).await;
    read_until(&mut ws, is("replayed")).await;
    // Attaching alone names the chat, without waiting for the next message to
    // continue the conversation (`replayed` comes after the row is written).
    assert_eq!(
        server.record(chat).unwrap().title.as_deref(),
        Some("/issue-flow 1183")
    );
    // Continuing the conversation keeps that name.
    send(&mut ws, json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}})).await;
    read_until(&mut ws, is("history")).await;
    send(&mut ws, json!({"type":"send","text":"other words"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(
        server.record(chat).unwrap().title.as_deref(),
        Some("/issue-flow 1183")
    );
}

#[tokio::test]
async fn a_restored_chat_keeps_the_name_it_has() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "first words");
    let chat = server.chat();
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some("sess-1"))
        .unwrap();
    store.set_claude_chat_title(chat, Some("my name")).unwrap();
    let mut ws = server.connect_chat(chat).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(
        server.record(chat).unwrap().title.as_deref(),
        Some("my name")
    );
}

#[tokio::test]
async fn a_restored_chat_whose_transcript_has_no_prompt_stays_unnamed() {
    let server = serve(Some("tok")).await;
    server.write_transcript_lines(
        "sess-1",
        &[
            json!({"type":"user","message":{"role":"user","content":"<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>sonnet</command-args>"}}),
            json!({"type":"user","message":{"role":"user","content":"<local-command-stdout>Set model to sonnet</local-command-stdout>"}}),
        ],
    );
    let chat = server.chat();
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some("sess-1"))
        .unwrap();
    let mut ws = server.connect_chat(chat).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.record(chat).unwrap().title, None);
}

#[tokio::test]
async fn a_restored_chat_whose_transcript_is_gone_keeps_its_row() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some("sess-missing"))
        .unwrap();
    store.set_claude_chat_title(chat, Some("old")).unwrap();
    let mut ws = server.connect_chat(chat).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(
        events.iter().any(|e| e["type"] == "history_unavailable"),
        "{events:?}"
    );
    assert_eq!(events.last().unwrap()["session_id"], "sess-missing");
    let record = server.record(chat).unwrap();
    assert_eq!(
        (record.claude_session_id.as_deref(), record.title.as_deref()),
        (Some("sess-missing"), Some("old"))
    );
}

#[tokio::test]
async fn a_restored_chat_whose_id_is_not_a_session_id_starts_anew() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some("-bad id"))
        .unwrap();
    store.set_claude_chat_title(chat, Some("old")).unwrap();
    let mut ws = server.connect_chat(chat).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert!(events[0]["session_id"].is_null());
    let record = server.record(chat).unwrap();
    assert_eq!((record.claude_session_id, record.title), (None, None));
}

#[tokio::test]
async fn a_conversation_another_chat_has_can_only_be_branched() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "earlier question");
    server.write_transcript("sess-2", "unrelated");
    let first = server.chat();
    let second = server.add_chat().await;
    server
        .service
        .store()
        .set_claude_chat_session_id(first, Some("sess-1"))
        .unwrap();

    // The list says which chat has each conversation.
    let (code, list) = server
        .http(
            "GET",
            &format!("/api/sessions/{}/claude/sessions", server.session_id),
            true,
        )
        .await;
    assert_eq!(code, 200);
    let chat_of = |id: &str| {
        list.as_array()
            .unwrap()
            .iter()
            .find(|s| s["session_id"] == id)
            .unwrap_or_else(|| panic!("{id} not in {list}"))["chat_id"]
            .clone()
    };
    assert_eq!(chat_of("sess-1"), json!(first.0));
    assert_eq!(chat_of("sess-2"), Value::Null);

    // Another chat cannot continue it ...
    let mut b = server.connect_chat(second).await;
    send(
        &mut b,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}}),
    )
    .await;
    let error = read_until(&mut b, is("error")).await.pop().unwrap();
    assert_eq!(error["status"], 409);
    assert_eq!(error["code"], "conversation_in_other_chat");
    assert!(server.hub.own_pids().is_empty());
    assert_eq!(server.record(second).unwrap().claude_session_id, None);

    // ... but may branch it, and may continue one nobody has.
    send(
        &mut b,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":true}}),
    )
    .await;
    read_until(&mut b, is("history")).await;
    send(
        &mut b,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-2","fork":false}}),
    )
    .await;
    read_until(&mut b, is("history")).await;
    assert_eq!(
        server.record(second).unwrap().claude_session_id.as_deref(),
        Some("sess-2")
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn attaching_again_to_a_restored_chat_keeps_one_history() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "earlier question");
    let chat = server.chat();
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some("sess-1"))
        .unwrap();
    let first = server.connect_chat(chat).await;
    drop(first);
    let mut second = server.connect_chat(chat).await;
    let events = read_until(&mut second, is("replayed")).await;
    let count = |kind: &str| events.iter().filter(|e| e["type"] == kind).count();
    assert_eq!((count("started"), count("history")), (1, 1), "{events:?}");
}

#[tokio::test]
async fn a_lost_worktree_forgets_the_conversations_and_nothing_is_restored() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "earlier question");
    let first = server.chat();
    let second = server.add_chat().await;
    let store = server.service.store();
    for (chat, title) in [(first, "one"), (second, "two")] {
        store
            .set_claude_chat_session_id(chat, Some("sess-1"))
            .unwrap();
        store.set_claude_chat_title(chat, Some(title)).unwrap();
    }
    // The slot went to another session (§42).
    server.hub.discard_session(server.sid()).await;
    for chat in [first, second] {
        let record = server.record(chat).unwrap();
        assert_eq!((record.claude_session_id, record.title), (None, None));
    }
    let mut ws = server.connect_chat(first).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert!(events[0]["session_id"].is_null());
}

#[tokio::test]
async fn a_transcript_of_another_worktree_is_not_restored() {
    let server = serve(Some("tok")).await;
    // The file is in this worktree's project directory but says another cwd.
    let cwd = server.worktree.canonicalize().unwrap();
    let dir = serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    std::fs::create_dir_all(&dir).unwrap();
    let line =
        json!({"type":"user","cwd":"/somewhere/else","message":{"role":"user","content":"hi"}});
    std::fs::write(dir.join("sess-x.jsonl"), line.to_string() + "\n").unwrap();
    let chat = server.chat();
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some("sess-x"))
        .unwrap();
    store.set_claude_chat_title(chat, Some("old")).unwrap();

    let mut ws = server.connect_chat(chat).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert!(events[0]["session_id"].is_null());
    let record = server.record(chat).unwrap();
    assert_eq!((record.claude_session_id, record.title), (None, None));
}

/// The session's path in the database goes through a link, and Claude Code's
/// directory is named after that path while its `cwd` is the real one.
#[cfg(unix)]
#[tokio::test]
async fn a_chat_is_restored_through_a_linked_worktree_path() {
    let server = serve(Some("tok")).await;
    let real = server.worktree.canonicalize().unwrap();
    let links = TempDir::new().unwrap();
    let link = links.path().canonicalize().unwrap().join("old-name");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    server
        .service
        .store()
        .set_session_worktree_path(SessionId(server.session_id), &link)
        .unwrap();
    let dir = serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &link);
    std::fs::create_dir_all(&dir).unwrap();
    let lines = [
        json!({"type":"user","cwd":real,"message":{"role":"user","content":"earlier question"}}),
        json!({"type":"assistant","cwd":real,"message":{"id":"h1","content":[{"type":"text","text":"earlier answer"}]}}),
    ];
    let body: String = lines.iter().map(|l| l.to_string() + "\n").collect();
    std::fs::write(dir.join("sess-1.jsonl"), body).unwrap();
    let chat = server.chat();
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some("sess-1"))
        .unwrap();
    store.set_claude_chat_title(chat, Some("old")).unwrap();

    let mut ws = server.connect_chat(chat).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(events.iter().any(|e| e["type"] == "history"), "{events:?}");
    assert!(
        events.iter().all(|e| e["type"] != "history_unavailable"),
        "{events:?}"
    );
    assert_eq!(events.last().unwrap()["session_id"], "sess-1");
    let record = server.record(chat).unwrap();
    assert_eq!(
        (record.claude_session_id.as_deref(), record.title.as_deref()),
        (Some("sess-1"), Some("old"))
    );
}

#[tokio::test]
async fn a_new_conversation_or_a_branch_empties_the_conversation_until_init() {
    // No `init` before a message: the row stays empty until then, however late it is read.
    let server = serve_with(Some("tok"), LATE_INIT_CLAUDE, Duration::from_secs(5)).await;
    server.write_transcript("sess-1", "earlier question");
    let store = server.service.store();
    let first = server.chat();
    let second = server.add_chat().await;
    for chat in [first, second] {
        store
            .set_claude_chat_session_id(chat, Some("old-conv"))
            .unwrap();
    }
    // A branch.
    let mut a = server.connect_chat(first).await;
    send(
        &mut a,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":true}}),
    )
    .await;
    read_until(&mut a, is("history")).await;
    wait_for("the old conversation to go", || {
        server.record(first).unwrap().claude_session_id.is_none()
    })
    .await;
    // A new conversation.
    let mut b = server.connect_chat(second).await;
    start(&mut b).await;
    read_until(&mut b, is("started")).await;
    wait_for("the old conversation to go", || {
        server.record(second).unwrap().claude_session_id.is_none()
    })
    .await;
    // `init` writes the new id.
    send(&mut b, json!({"type":"send","text":"hello"})).await;
    read_until(&mut b, is("init")).await;
    wait_for("init's id", || {
        server.record(second).unwrap().claude_session_id.as_deref() == Some("late")
    })
    .await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn only_one_of_two_simultaneous_resumes_gets_the_conversation() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "earlier question");
    let first = server.chat();
    let second = server.add_chat().await;
    let mut a = server.connect_chat(first).await;
    let mut b = server.connect_chat(second).await;
    read_until(&mut a, is("replayed")).await;
    read_until(&mut b, is("replayed")).await;
    let resume = json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}});
    send(&mut a, resume.clone()).await;
    send(&mut b, resume).await;
    let done = |e: &Value| e["type"] == "history" || e["type"] == "error";
    let last_a = read_until(&mut a, done).await.pop().unwrap();
    let last_b = read_until(&mut b, done).await.pop().unwrap();
    let errors = [&last_a, &last_b]
        .iter()
        .filter(|e| e["code"] == "conversation_in_other_chat")
        .count();
    assert_eq!(errors, 1, "{last_a} {last_b}");
    let holders = [first, second]
        .iter()
        .filter(|c| server.record(**c).unwrap().claude_session_id.as_deref() == Some("sess-1"))
        .count();
    assert_eq!(holders, 1);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_closed_chat_cannot_be_attached_or_made_again() {
    let server = serve(Some("tok")).await;
    let store = server.service.store();
    let chat = store.insert_claude_chat(server.sid()).unwrap();
    // Its row is gone.
    store.delete_claude_chat(chat).unwrap();
    let error = server
        .hub
        .attach(server.sid(), chat, &server.worktree)
        .await
        .err()
        .expect("refused");
    assert!(
        error
            .downcast_ref::<serpiff_server::claude_chat::ChatClosed>()
            .is_some()
    );
    // Closed through the hub while its row is still there (the order of a
    // `DELETE` that a connection overtakes).
    let chat = store.insert_claude_chat(server.sid()).unwrap();
    server.hub.stop_chat(server.sid(), chat).await;
    let error = server
        .hub
        .attach(server.sid(), chat, &server.worktree)
        .await
        .err()
        .expect("refused");
    assert!(
        error
            .downcast_ref::<serpiff_server::claude_chat::ChatClosed>()
            .is_some()
    );
}

#[tokio::test]
async fn a_message_that_is_not_a_prompt_does_not_name_the_chat() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    for text in ["/help", "<command-name>x</command-name>"] {
        send(&mut ws, json!({"type":"send","text":text})).await;
        read_until(&mut ws, is("result")).await;
    }
    assert_eq!(server.record(chat).unwrap().title, None);
    send(&mut ws, json!({"type":"send","text":"a real question"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("the name", || server.record(chat).unwrap().title.is_some()).await;
    assert_eq!(
        server.record(chat).unwrap().title.as_deref(),
        Some("a real question")
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn stop_all_stops_every_chat() {
    let server = serve(Some("tok")).await;
    let first = server.chat();
    let second = server.add_chat().await;
    let mut a = server.connect_chat(first).await;
    let mut b = server.connect_chat(second).await;
    start(&mut a).await;
    read_until(&mut a, is("init")).await;
    start(&mut b).await;
    read_until(&mut b, is("init")).await;
    let pids = server.hub.own_pids();
    assert_eq!(pids.len(), 2);
    server.hub.stop_all().await;
    for pid in pids {
        wait_until_dead(pid).await;
    }
    assert!(server.hub.own_pids().is_empty());
}

#[tokio::test]
async fn the_list_shows_another_chats_own_process_by_chat_id_and_not_as_running() {
    let server = serve(Some("tok")).await;
    server.write_transcript("fake-session", "earlier question");
    let first = server.chat();
    let mut a = server.connect_chat(first).await;
    start(&mut a).await;
    read_until(&mut a, is("init")).await;
    // The registry lists serpiff's own process as Claude Code does.
    let registry = server.home.path().join(".claude/sessions");
    std::fs::create_dir_all(&registry).unwrap();
    let pid = server.pid();
    std::fs::write(
        registry.join(format!("{pid}.json")),
        json!({"pid": pid, "sessionId": "fake-session"}).to_string(),
    )
    .unwrap();
    let (code, list) = server
        .http(
            "GET",
            &format!("/api/sessions/{}/claude/sessions", server.session_id),
            true,
        )
        .await;
    assert_eq!(code, 200);
    let entry = &list.as_array().unwrap()[0];
    assert_eq!(entry["session_id"], "fake-session");
    assert_eq!(entry["running"], false);
    wait_for("the row", || {
        server.record(first).unwrap().claude_session_id.as_deref() == Some("fake-session")
    })
    .await;
    let (_, list) = server
        .http(
            "GET",
            &format!("/api/sessions/{}/claude/sessions", server.session_id),
            true,
        )
        .await;
    assert_eq!(list[0]["chat_id"], json!(first.0));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_start_api_uses_the_default_chat_and_leaves_the_others() {
    let server = serve(Some("tok")).await;
    server.make_develop();
    let first = server.chat();
    let second = server.add_chat().await;
    let (code, body) = server.api_start(json!({"text":"hi there"})).await;
    assert_eq!(code, 200, "{body}");
    wait_for("the default chat's row", || {
        server.record(first).unwrap().title.as_deref() == Some("hi there")
    })
    .await;
    assert_eq!(
        server.record(first).unwrap().claude_session_id.as_deref(),
        Some("fake-session")
    );
    let other = server.record(second).unwrap();
    assert_eq!((other.claude_session_id, other.title), (None, None));
    assert_eq!(server.hub.activity(server.sid(), second), None);
    assert_eq!(server.hub.own_pids().len(), 1);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_start_that_gives_up_after_claiming_puts_the_row_back() {
    // The old process ignores its stdin, so the start waits for the grace
    // period; a newer connection takes over meanwhile.
    let server = serve_with(Some("tok"), FAKE_CLAUDE, Duration::from_secs(2)).await;
    server.write_transcript("sess-1", "earlier question");
    let chat = server.chat();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"nolisten"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("init's id", || {
        server.record(chat).unwrap().claude_session_id.as_deref() == Some("fake-session")
    })
    .await;

    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}}),
    )
    .await;
    wait_for("the claim", || {
        server.record(chat).unwrap().claude_session_id.as_deref() == Some("sess-1")
    })
    .await;
    // Overtaken: this connection replaces the one whose start is waiting.
    let _second = server.connect().await;
    wait_for("the row to be put back", || {
        server.record(chat).unwrap().claude_session_id.as_deref() == Some("fake-session")
    })
    .await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn another_chats_conversation_in_memory_alone_refuses_a_resume() {
    let server = serve(Some("tok")).await;
    let first = server.chat();
    let second = server.add_chat().await;
    let mut a = server.connect_chat(first).await;
    start(&mut a).await;
    read_until(&mut a, is("init")).await;
    wait_for("init's id", || {
        server.record(first).unwrap().claude_session_id.is_some()
    })
    .await;
    // The row forgets it; the running chat still has it.
    server
        .service
        .store()
        .set_claude_chat_session_id(first, None)
        .unwrap();
    let mut b = server.connect_chat(second).await;
    send(
        &mut b,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"fake-session","fork":false}}),
    )
    .await;
    let error = read_until(&mut b, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "conversation_in_other_chat");
    assert_eq!(server.record(second).unwrap().claude_session_id, None);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_readable_head_without_history_restores_an_empty_history_and_keeps_the_row() {
    let server = serve(Some("tok")).await;
    // The first line says the worktree; nothing in it is history.
    let cwd = server.worktree.canonicalize().unwrap();
    let dir = serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    std::fs::create_dir_all(&dir).unwrap();
    let line = json!({"type":"summary","cwd":cwd});
    std::fs::write(dir.join("sess-h.jsonl"), line.to_string() + "\n").unwrap();
    let chat = server.chat();
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some("sess-h"))
        .unwrap();
    store.set_claude_chat_title(chat, Some("kept")).unwrap();

    let mut ws = server.connect_chat(chat).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_eq!(events.last().unwrap()["session_id"], "sess-h");
    let record = server.record(chat).unwrap();
    assert_eq!(record.claude_session_id.as_deref(), Some("sess-h"));
    assert_eq!(record.title.as_deref(), Some("kept"));
}

#[tokio::test]
async fn a_start_waiting_for_the_old_process_does_not_undo_a_lost_slot() {
    let server = serve_with(Some("tok"), FAKE_CLAUDE, Duration::from_secs(3)).await;
    server.write_transcript("sess-1", "earlier question");
    let chat = server.chat();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"nolisten"})).await;
    read_until(&mut ws, is("result")).await;
    wait_for("init's id", || {
        server.record(chat).unwrap().claude_session_id.as_deref() == Some("fake-session")
    })
    .await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"sess-1","fork":false}}),
    )
    .await;
    wait_for("the claim", || {
        server.record(chat).unwrap().claude_session_id.as_deref() == Some("sess-1")
    })
    .await;
    // The slot goes while the start waits for the old process to end.
    server.hub.discard_session(server.sid()).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let record = server.record(chat).unwrap();
    assert_eq!((record.claude_session_id, record.title), (None, None));
}

// == Stopping for an account error (docs/design.md §47, Issue #1148) ========

async fn account_failed(grace_secs: u64) -> (Server, Ws, u32) {
    let server = serve_with(
        Some("tok"),
        ACCOUNT_ERROR_CLAUDE,
        Duration::from_secs(grace_secs),
    )
    .await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid = server.pid();
    send(&mut ws, json!({"type":"send","text":"authfail"})).await;
    let events = read_until(&mut ws, is("exited")).await;
    assert_eq!(events.last().unwrap()["reason"], "account_error");
    // The process is still ending (it ignores the end of stdin).
    assert!(process_alive(pid));
    (server, ws, pid)
}

#[tokio::test]
async fn exited_is_told_at_once_and_the_row_keeps_the_session_id() {
    let (server, mut ws, pid) = account_failed(3).await;
    let record = server.record(server.chat()).unwrap();
    assert_eq!(record.claude_session_id.as_deref(), Some("slow-acct"));
    // A stop meanwhile is the stop of a chat without a process: a new
    // conversation, and no second `exited`.
    send(&mut ws, json!({"type":"stop"})).await;
    // Messages of one connection are handled in order: this refusal (not a
    // message id) comes after the stop has been handled.
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"x"}),
    )
    .await;
    read_until(&mut ws, is("error")).await;
    drop(ws);
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(
        !events.iter().any(is("exited")) && !events.iter().any(is("api_error")),
        "{:?}",
        kinds(&events)
    );
    assert!(
        server
            .record(server.chat())
            .unwrap()
            .claude_session_id
            .is_none()
    );
    wait_until_dead(pid).await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_start_waits_for_the_stopped_process_to_end_before_resuming() {
    let (server, mut ws, old) = account_failed(2).await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"slow-acct","fork":false}}),
    )
    .await;
    read_until(&mut ws, is("init")).await;
    // The old process had ended when the new one was started.
    assert!(!process_alive(old));
    let starts = server.recorded("starts");
    assert_eq!(starts.lines().count(), 2, "{starts}");
    assert_ne!(server.pid(), old);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_rewind_preview_while_the_stopped_process_ends_is_busy() {
    let (server, mut ws, old) = account_failed(2).await;
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u-two"}),
    )
    .await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "busy");
    assert_eq!(server.recorded("starts").lines().count(), 1);
    wait_until_dead(old).await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn an_account_error_without_a_result_does_not_stop_the_next_conversation() {
    let server = serve_with(Some("tok"), ACCOUNT_ERROR_CLAUDE, Duration::from_secs(2)).await;
    server.make_develop();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"dieapi"})).await;
    let events = read_until(&mut ws, is("exited")).await;
    assert_ne!(events.last().unwrap()["reason"], "account_error");
    // The next conversation starts without `take_proc_locked` (§65).
    let (code, body) = server.api_start(json!({"text":"fine"})).await;
    assert_eq!(code, 200, "{body}");
    read_until(&mut ws, is("result")).await;
    send(&mut ws, json!({"type":"send","text":"fine"})).await;
    let events = read_until(&mut ws, is("result")).await;
    assert!(!events.iter().any(is("exited")) && !events.iter().any(is("error")));
    assert_eq!(server.recorded("starts").lines().count(), 2);
    server.hub.stop_session(server.sid()).await;
}

// == Resuming the chats an app update interrupted (docs/design.md §67) ======

/// Like the real `claude`, each process has a session id of its own (`s-<pid>`)
/// unless it is resumed (`--resume <id>` keeps the id). Records each start's
/// arguments (`starts`) and every stdin line (`stdin`); `hang` never answers,
/// `needperm` asks for a permission, `addtask` answers and says it has a
/// background task, anything else gets a `result`.
const RESUMABLE_CLAUDE: &str = r##"
sid="s-$$"
prev=""
for a in "$@"; do
  [ "$prev" = "--resume" ] && sid="$a"
  prev="$a"
done
printf '%s\n' "$*" >> '@D@/starts'
pwd -P >> '@D@/cwds'
printf '%s\n' '{"type":"system","subtype":"init","session_id":"'$sid'","model":"fake-model","permissionMode":"default","cwd":"/x"}'
RESULT='{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.1,"result":"ok"}'
while IFS= read -r line; do
  # Not a message: written after the first `init` (docs/design.md §47 "エフォート").
  case "$line" in *'"subtype":"initialize"'*) continue ;; esac
  printf '%s\n' "$line" >> '@D@/stdin'
  case "$line" in
    *hang*) ;;
    *needperm*)
      printf '%s\n' '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"description":"List","tool_use_id":"tu-1"}}' ;;
    *addtask*)
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[{"id":"t1"}]}' "$RESULT" ;;
    *cleartask*)
      printf '%s\n' '{"type":"system","subtype":"background_tasks_changed","tasks":[]}' "$RESULT" ;;
    *) printf '%s\n' "$RESULT" ;;
  esac
done
"##;

const GRACE: Duration = Duration::from_secs(5);

/// Starts a process in `chat` and sends `text` until the chat is in the state `want`.
async fn chat_in(server: &Server, chat: ChatId, text: &str, want: Option<ChatActivity>) {
    let mut ws = server.connect_chat(chat).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":text})).await;
    if want == Some(ChatActivity::Idle) || text == "addtask" {
        // Idle is also what it is before the message is taken: wait for the answer.
        read_until(&mut ws, is("result")).await;
    }
    let (sid, hub) = (server.sid(), Arc::clone(&server.hub));
    wait_for("the activity", move || hub.activity(sid, chat) == want).await;
    // A connection is not needed: the chat keeps its state without one.
    drop(ws);
}

/// Three chats of the session: answering (`hang`), waiting for a permission
/// (`needperm`) and idle (`done`), and the control bound to the server's hub.
async fn three_chats() -> (Server, [ChatId; 3], serpiff_server::ChatResumeControl) {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    let first = server.chat();
    let second = server
        .service
        .store()
        .add_claude_chat(server.sid())
        .unwrap();
    let third = server
        .service
        .store()
        .add_claude_chat(server.sid())
        .unwrap();
    chat_in(&server, first, "hang", Some(ChatActivity::Busy)).await;
    chat_in(&server, second, "needperm", Some(ChatActivity::Permission)).await;
    chat_in(&server, third, "done", Some(ChatActivity::Idle)).await;
    // The display language follows the OS unless it is set.
    server
        .service
        .store()
        .set_ui_language(serpiff_i18n::UiLanguage::En)
        .unwrap();
    // Each conversation has its transcript, as the real `claude` writes one; a resume of a
    // conversation without it has nothing to go on.
    for chat in [first, second, third] {
        server.write_transcript(&conversation_of(&server, chat), "the first prompt");
    }
    let control = serpiff_server::ChatResumeControl::new();
    control.bind(Arc::clone(&server.service), Arc::clone(&server.hub));
    (server, [first, second, third], control)
}

/// The Claude Code conversation `chat`'s row has.
fn conversation_of(server: &Server, chat: ChatId) -> String {
    server
        .service
        .store()
        .get_claude_chat(chat)
        .unwrap()
        .unwrap()
        .claude_session_id
        .unwrap()
}

/// What a restarted server has: a new hub over the same database and home,
/// and a control bound to it.
fn after_restart(server: &Server) -> (Arc<ClaudeChatHub>, serpiff_server::ChatResumeControl) {
    let hub = Arc::new(ClaudeChatHub::with_options(
        Some(server.home.path().to_path_buf()),
        GRACE,
    ));
    // The server connects the hub to the store when it builds its state, before any resume.
    let _ = serpiff_server::app_with_claude_chat(
        Arc::clone(&server.service),
        Some("tok".to_string()),
        Arc::clone(&hub),
    );
    let control = serpiff_server::ChatResumeControl::new();
    control.bind(Arc::clone(&server.service), Arc::clone(&hub));
    (hub, control)
}

async fn resumed(handles: Vec<tokio::task::JoinHandle<bool>>) -> Vec<bool> {
    let mut done = Vec::new();
    for handle in handles {
        done.push(handle.await.unwrap());
    }
    done
}

fn mark_rows(server: &Server) -> usize {
    // `take` deletes, so the rows are counted through it.
    server
        .service
        .store()
        .take_update_chat_resumes(i64::MAX)
        .unwrap()
        .len()
}

#[tokio::test]
async fn marking_picks_answering_and_permission_waiting_chats_only() {
    let (server, [busy, permission, idle], control) = three_chats().await;
    assert_eq!(control.count(), 2);
    assert_eq!(control.mark(ChatResumeKind::Update).await.unwrap(), 2);
    let marks = server
        .service
        .store()
        .take_update_chat_resumes(600)
        .unwrap();
    let chats: Vec<ChatId> = marks.iter().map(|m| m.chat_id).collect();
    assert_eq!(chats, [busy, permission]);
    assert!(!chats.contains(&idle));
    for mark in &marks {
        assert!(mark.claude_session_id.starts_with("s-"), "{mark:?}");
        // The model the user chose, not the name `init` reports.
        assert_eq!(mark.model, "opus");
        assert_eq!(mark.mode, "default");
        assert_eq!(
            mark.prompt,
            "The app restarted for an update and interrupted you. Continue from where you left off."
        );
    }
    server.hub.stop_all().await;
}

#[tokio::test]
async fn background_tasks_count_until_they_end_and_the_text_follows_the_language() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    let chat = server.chat();
    chat_in(&server, chat, "addtask", Some(ChatActivity::Busy)).await;
    server
        .service
        .store()
        .set_ui_language(serpiff_i18n::UiLanguage::En)
        .unwrap();
    let control = serpiff_server::ChatResumeControl::new();
    control.bind(Arc::clone(&server.service), Arc::clone(&server.hub));
    // The turn is over (`chat_in` read its `result`); only a background task keeps the chat
    // busy, and the restart would stop that task (docs/design.md §67).
    assert_eq!(
        server.hub.activity(server.sid(), chat),
        Some(ChatActivity::Busy)
    );
    assert_eq!(control.count(), 1);
    assert_eq!(control.mark(ChatResumeKind::Update).await.unwrap(), 1);
    let marks = server
        .service
        .store()
        .take_update_chat_resumes(600)
        .unwrap();
    assert_eq!(marks.len(), 1);
    assert_eq!(marks[0].chat_id, chat);
    assert_eq!(
        marks[0].prompt,
        "The app restarted for an update and interrupted you. Continue from where you left off."
    );
    // Once the task is gone the chat is idle again and is not counted.
    let mut ws = server.connect_chat(chat).await;
    read_until(&mut ws, is("replayed")).await;
    send(&mut ws, json!({"type":"send","text":"cleartask"})).await;
    let (sid, hub) = (server.sid(), Arc::clone(&server.hub));
    wait_for("idle", move || {
        hub.activity(sid, chat) == Some(ChatActivity::Idle)
    })
    .await;
    assert_eq!(control.count(), 0);
    assert_eq!(control.mark(ChatResumeKind::Update).await.unwrap(), 0);
    server.hub.stop_all().await;

    // Japanese when that is the display language, and an older mark is replaced.
    let (server, [busy, ..], control) = three_chats().await;
    control.mark(ChatResumeKind::Update).await.unwrap();
    server
        .service
        .store()
        .set_ui_language(serpiff_i18n::UiLanguage::Ja)
        .unwrap();
    assert_eq!(control.mark(ChatResumeKind::Update).await.unwrap(), 2);
    let marks = server
        .service
        .store()
        .take_update_chat_resumes(600)
        .unwrap();
    assert_eq!(marks.len(), 2);
    assert_eq!(marks[0].chat_id, busy);
    assert_eq!(
        marks[0].prompt,
        "アプリの更新で中断しました。中断したところから続けてください。"
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn marked_chats_resume_at_startup_with_their_conversation_model_mode_and_text() {
    let (server, [busy, permission, _idle], control) = three_chats().await;
    let rows = |chat: ChatId| {
        server
            .service
            .store()
            .get_claude_chat(chat)
            .unwrap()
            .unwrap()
            .claude_session_id
            .unwrap()
    };
    let (busy_id, permission_id) = (rows(busy), rows(permission));
    assert_eq!(control.mark(ChatResumeKind::Update).await.unwrap(), 2);
    server.hub.stop_all().await;
    let starts_before = server.recorded("starts").lines().count();

    let (hub, control) = after_restart(&server);
    let handles = control.resume_marked(true).await;
    assert_eq!(resumed(handles).await, [true, true]);
    // `resume_marked` returns once the messages are sent: the fake records them a moment later.
    wait_for("the resumed processes", || {
        server.recorded("stdin").matches("Continue from").count() == 2
    })
    .await;
    let starts = server.recorded("starts");
    assert_eq!(starts.lines().count(), starts_before + 2, "{starts}");
    assert!(starts.contains(&format!("--resume {busy_id}")), "{starts}");
    assert!(
        starts.contains(&format!("--resume {permission_id}")),
        "{starts}"
    );
    assert!(starts.contains("--model opus"), "{starts}");
    assert!(starts.contains("--permission-mode default"), "{starts}");
    // The text went to claude as the user's message, once per chat.
    let stdin = server.recorded("stdin");
    assert_eq!(
        stdin.matches("Continue from where you left off.").count(),
        2
    );
    // The marks are gone, and the chats run again under the new hub.
    assert_eq!(mark_rows(&server), 0);
    assert!(hub.activity(server.sid(), busy).is_some());
    assert!(hub.activity(server.sid(), permission).is_some());
    hub.stop_all().await;
}

/// A page's WebSocket to `chat` through `hub` (what the restarted server has), and the token
/// that stops its server.
async fn attach_through(
    server: &Server,
    hub: &Arc<ClaudeChatHub>,
    chat: ChatId,
) -> (Ws, CancellationToken) {
    let (router, _events, shutdown, ..) = serpiff_server::app_with_claude_chat(
        Arc::clone(&server.service),
        Some("tok".to_string()),
        Arc::clone(hub),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let stop = shutdown.clone();
    tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(stop.cancelled_owned())
            .await
            .unwrap();
    });
    let url = format!(
        "ws://127.0.0.1:{port}/api/sessions/{}/claude?token=tok&chat={}",
        server.session_id, chat.0
    );
    let mut request = url.into_client_request().unwrap();
    request.headers_mut().insert(
        "Origin",
        format!("http://127.0.0.1:{port}").parse().unwrap(),
    );
    let (ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    (ws, shutdown)
}

#[tokio::test]
async fn the_resumed_message_shows_in_the_chat_as_the_users() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    let chat = server.chat();
    chat_in(&server, chat, "hang", Some(ChatActivity::Busy)).await;
    server
        .service
        .store()
        .set_ui_language(serpiff_i18n::UiLanguage::En)
        .unwrap();
    let control = serpiff_server::ChatResumeControl::new();
    control.bind(Arc::clone(&server.service), Arc::clone(&server.hub));
    assert_eq!(control.mark(ChatResumeKind::Update).await.unwrap(), 1);
    server.hub.stop_all().await;
    // The conversation's transcript, which the resume reads for the page that comes later.
    let id = server
        .service
        .store()
        .get_claude_chat(chat)
        .unwrap()
        .unwrap()
        .claude_session_id
        .unwrap();
    server.write_transcript(&id, "the first prompt");
    let (hub, control) = after_restart(&server);
    assert_eq!(resumed(control.resume_marked(true).await).await, [true]);
    // Attach through the hub the new server would have: its events are kept.
    let (mut ws, shutdown) = attach_through(&server, &hub, chat).await;
    let events = read_until(&mut ws, is("replayed")).await;
    // The earlier conversation, then the continue message: `started`, `history`, `user`.
    let kinds: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    let at = |kind: &str| kinds.iter().position(|k| *k == kind).expect(kind);
    assert!(at("started") < at("history"), "{kinds:?}");
    assert!(at("history") < at("user"), "{kinds:?}");
    assert!(
        events[at("history")]
            .to_string()
            .contains("the first prompt")
    );
    let user = &events[at("user")];
    assert!(
        user["text"]
            .as_str()
            .unwrap()
            .starts_with("The app restarted"),
        "{events:?}"
    );
    assert_eq!(events.last().unwrap()["running"], true);
    hub.stop_all().await;
    shutdown.cancel();
}

#[tokio::test]
async fn an_expired_mark_is_dropped_without_resuming() {
    let (server, [busy, ..], control) = three_chats().await;
    control.mark(ChatResumeKind::Update).await.unwrap();
    server.hub.stop_all().await;
    // Eleven minutes old: past the ten the design allows.
    let starts_before = server.recorded("starts").lines().count();
    server.service.store().age_chat_resume(busy, 11).unwrap();
    let (hub, control) = after_restart(&server);
    // Only the other mark is fresh.
    assert_eq!(resumed(control.resume_marked(true).await).await, [true]);
    wait_for("the resumed process", || {
        server.recorded("starts").lines().count() == starts_before + 1
    })
    .await;
    assert!(hub.activity(server.sid(), busy).is_none());
    assert_eq!(mark_rows(&server), 0);
    hub.stop_all().await;
}

#[tokio::test]
async fn a_mark_whose_conversation_differs_from_the_chats_is_not_resumed() {
    let (server, [busy, permission, _], control) = three_chats().await;
    control.mark(ChatResumeKind::Update).await.unwrap();
    server.hub.stop_all().await;
    // The chat went on with another conversation after the mark.
    server
        .service
        .store()
        .set_claude_chat_session_id(busy, Some("11111111-1111-1111-1111-111111111111"))
        .unwrap();
    let starts_before = server.recorded("starts").lines().count();
    let (hub, control) = after_restart(&server);
    assert_eq!(
        resumed(control.resume_marked(true).await).await,
        [false, true]
    );
    wait_for("the resumed process", || {
        server.recorded("starts").lines().count() == starts_before + 1
    })
    .await;
    assert!(hub.activity(server.sid(), busy).is_none());
    assert!(hub.activity(server.sid(), permission).is_some());
    assert_eq!(mark_rows(&server), 0);
    hub.stop_all().await;
}

#[tokio::test]
async fn a_mark_of_a_deleted_chat_goes_with_it_and_a_second_start_resumes_nothing() {
    let (server, [busy, permission, _], control) = three_chats().await;
    control.mark(ChatResumeKind::Update).await.unwrap();
    server.hub.stop_all().await;
    assert_eq!(
        server
            .service
            .store()
            .close_claude_chat(server.sid(), busy)
            .unwrap(),
        ChatCloseOutcome::Deleted
    );
    let (hub, control) = after_restart(&server);
    assert_eq!(resumed(control.resume_marked(true).await).await, [true]);
    assert!(hub.activity(server.sid(), permission).is_some());
    // The marks were deleted before resuming: the next start finds none.
    assert!(control.resume_marked(true).await.is_empty());
    hub.stop_all().await;
}

#[tokio::test]
async fn nothing_is_marked_or_resumed_before_the_server_binds_the_control() {
    let control = serpiff_server::ChatResumeControl::new();
    assert_eq!(control.count(), 0);
    assert!(control.mark(ChatResumeKind::Update).await.is_err());
    assert!(control.resume_marked(true).await.is_empty());
}

#[tokio::test]
async fn a_mark_is_not_resumed_while_another_process_keeps_the_conversation_open() {
    let (server, [busy, ..], control) = three_chats().await;
    control.mark(ChatResumeKind::Update).await.unwrap();
    server.hub.stop_all().await;
    let id = server
        .service
        .store()
        .get_claude_chat(busy)
        .unwrap()
        .unwrap()
        .claude_session_id
        .unwrap();
    // A process of another Claude Code that has the conversation open: this test process.
    let registry = server.home.path().join(".claude/sessions");
    std::fs::create_dir_all(&registry).unwrap();
    std::fs::write(
        registry.join("1.json"),
        json!({"pid": std::process::id(), "sessionId": id}).to_string(),
    )
    .unwrap();
    server.write_transcript(&id, "the first prompt");
    let starts_before = server.recorded("starts").lines().count();
    let (hub, control) = after_restart(&server);
    let control = control.with_retry_delay(Duration::from_millis(20));
    // The busy chat is refused after its tries; the other one resumes.
    assert_eq!(
        resumed(control.resume_marked(true).await).await,
        [false, true]
    );
    wait_for("the other chat's process", || {
        server.recorded("starts").lines().count() == starts_before + 1
    })
    .await;
    assert!(hub.activity(server.sid(), busy).is_none());
    assert_eq!(server.service.store().count_chat_resumes().unwrap(), 0);
    // The refused chat is not left empty in the hub: a page that attaches sees the
    // conversation its row has.
    let (mut ws, shutdown) = attach_through(&server, &hub, busy).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "history" && e.to_string().contains("the first prompt")),
        "{events:?}"
    );
    assert_eq!(events.last().unwrap()["session_id"], id);
    assert_eq!(events.last().unwrap()["running"], false);
    shutdown.cancel();
    hub.stop_all().await;
}

#[tokio::test]
async fn marks_are_dropped_without_resuming_when_the_agreement_is_not_given() {
    let (server, _chats, control) = three_chats().await;
    control.mark(ChatResumeKind::Update).await.unwrap();
    server.hub.stop_all().await;
    let starts_before = server.recorded("starts").lines().count();
    let (hub, control) = after_restart(&server);
    assert!(control.resume_marked(false).await.is_empty());
    assert_eq!(server.service.store().count_chat_resumes().unwrap(), 0);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(server.recorded("starts").lines().count(), starts_before);
    hub.stop_all().await;
}

#[tokio::test]
async fn the_marked_model_is_the_one_the_user_chose() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    let chat = server.chat();
    // `init` says `fake-model`; the user chose `opus[1m]`.
    let mut ws = server.connect_chat(chat).await;
    read_until(&mut ws, is("replayed")).await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus[1m]","mode":"default"}),
    )
    .await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    let (sid, hub) = (server.sid(), Arc::clone(&server.hub));
    wait_for("busy", move || {
        hub.activity(sid, chat) == Some(ChatActivity::Busy)
    })
    .await;
    let control = serpiff_server::ChatResumeControl::new();
    control.bind(Arc::clone(&server.service), Arc::clone(&server.hub));
    assert_eq!(control.mark(ChatResumeKind::Update).await.unwrap(), 1);
    let marks = server
        .service
        .store()
        .take_update_chat_resumes(600)
        .unwrap();
    assert_eq!(marks[0].model, "opus[1m]");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_mark_of_another_worktrees_conversation_empties_the_row_and_starts_nothing() {
    let (server, [busy, permission, _], control) = three_chats().await;
    control.mark(ChatResumeKind::Update).await.unwrap();
    server.hub.stop_all().await;
    // The busy chat's transcript is another worktree's: its `cwd` is not this worktree.
    let gone = conversation_of(&server, busy);
    let cwd = server.worktree.canonicalize().unwrap();
    let dir = serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    let line =
        json!({"type":"user","cwd":"/somewhere/else","message":{"role":"user","content":"hi"}});
    std::fs::write(dir.join(format!("{gone}.jsonl")), line.to_string() + "\n").unwrap();
    // The row has a name, which an emptied row loses too.
    server
        .service
        .store()
        .set_claude_chat_title(busy, Some("old"))
        .unwrap();
    let starts_before = server.recorded("starts").lines().count();
    let (hub, control) = after_restart(&server);
    assert_eq!(
        resumed(control.resume_marked(true).await).await,
        [false, true]
    );
    wait_for("the other chat's process", || {
        server.recorded("starts").lines().count() == starts_before + 1
    })
    .await;
    assert!(!server.recorded("starts").contains(&gone));
    assert!(hub.activity(server.sid(), busy).is_none());
    let row = |chat| {
        server
            .service
            .store()
            .get_claude_chat(chat)
            .unwrap()
            .unwrap()
    };
    assert_eq!(row(busy).claude_session_id, None);
    assert_eq!(row(busy).title, None);
    assert!(row(permission).claude_session_id.is_some());
    assert_eq!(server.service.store().count_chat_resumes().unwrap(), 0);
    hub.stop_all().await;
}

#[tokio::test]
async fn a_mark_whose_transcript_is_missing_keeps_the_row_and_starts_nothing() {
    let (server, [busy, permission, _], control) = three_chats().await;
    control.mark(ChatResumeKind::Update).await.unwrap();
    server.hub.stop_all().await;
    // The busy chat's transcript is gone (deleted).
    let gone = conversation_of(&server, busy);
    let cwd = server.worktree.canonicalize().unwrap();
    let dir = serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    std::fs::remove_file(dir.join(format!("{gone}.jsonl"))).unwrap();
    server
        .service
        .store()
        .set_claude_chat_title(busy, Some("old"))
        .unwrap();
    let starts_before = server.recorded("starts").lines().count();
    let (hub, control) = after_restart(&server);
    assert_eq!(
        resumed(control.resume_marked(true).await).await,
        [false, true]
    );
    wait_for("the other chat's process", || {
        server.recorded("starts").lines().count() == starts_before + 1
    })
    .await;
    assert!(!server.recorded("starts").contains(&gone));
    assert!(hub.activity(server.sid(), busy).is_none());
    let row = |chat| {
        server
            .service
            .store()
            .get_claude_chat(chat)
            .unwrap()
            .unwrap()
    };
    assert_eq!(row(busy).claude_session_id.as_deref(), Some(gone.as_str()));
    assert_eq!(row(busy).title.as_deref(), Some("old"));
    assert!(row(permission).claude_session_id.is_some());
    assert_eq!(server.service.store().count_chat_resumes().unwrap(), 0);
    // A page that attaches sees the conversation as `history_unavailable`.
    let (mut ws, shutdown) = attach_through(&server, &hub, busy).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(
        events.iter().any(|e| e["type"] == "history_unavailable"),
        "{events:?}"
    );
    assert_eq!(events.last().unwrap()["session_id"], gone.as_str());
    assert_eq!(server.recorded("starts").lines().count(), starts_before + 1);
    shutdown.cancel();
    hub.stop_all().await;
}

// -- docs/design.md §67 "Quit のあとの再開" -------------------------------------------------

/// A router over `server`'s service with `hub` and `control`, the way the app's server has them.
fn resumes_router(
    server: &Server,
    hub: &Arc<ClaudeChatHub>,
    control: serpiff_server::ChatResumeControl,
) -> Router {
    serpiff_server::app_with_chat_resume(
        Arc::clone(&server.service),
        Some("tok".to_string()),
        Arc::clone(hub),
        Arc::new(control),
    )
}

async fn resumes_http(router: &Router, method: &str, body: Option<Value>) -> (u16, Value) {
    resumes_http_with(router, method, body, true).await
}

async fn resumes_http_with(
    router: &Router,
    method: &str,
    body: Option<Value>,
    token: bool,
) -> (u16, Value) {
    let mut request = Request::builder().method(method).uri("/api/chat-resumes");
    if token {
        request = request.header("x-serpiff-token", "tok");
    }
    let body = match body {
        Some(body) => {
            request = request.header("content-type", "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}

fn quit_rows(server: &Server) -> Vec<ChatId> {
    server
        .service
        .store()
        .list_quit_chat_resumes()
        .unwrap()
        .into_iter()
        .map(|q| q.resume.chat_id)
        .collect()
}

#[tokio::test]
async fn a_quit_mark_has_its_state_and_text_and_is_not_resumed_at_startup() {
    let (server, [busy, permission, _idle], control) = three_chats().await;
    assert_eq!(control.mark(ChatResumeKind::Quit).await.unwrap(), 2);
    let quit = server.service.store().list_quit_chat_resumes().unwrap();
    assert_eq!(
        quit.iter().map(|q| q.resume.chat_id).collect::<Vec<_>>(),
        [busy, permission]
    );
    assert_eq!(quit[0].resume.state, ChatResumeState::Answering);
    assert_eq!(quit[1].resume.state, ChatResumeState::Permission);
    assert_eq!(
        quit[0].resume.prompt,
        "The app was quit and interrupted you. Continue from where you left off."
    );
    server.hub.stop_all().await;
    let starts_before = server.recorded("starts").lines().count();
    // The next start takes no quit mark: nothing starts and the marks stay.
    let (hub, control) = after_restart(&server);
    assert!(control.resume_marked(true).await.is_empty());
    assert!(control.resume_marked(false).await.is_empty());
    assert_eq!(quit_rows(&server), [busy, permission]);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(server.recorded("starts").lines().count(), starts_before);
    // A quit mark past 7 days is deleted by the start.
    server
        .service
        .store()
        .age_chat_resume(busy, 8 * 24 * 60)
        .unwrap();
    assert!(control.resume_marked(true).await.is_empty());
    assert_eq!(quit_rows(&server), [permission]);
    hub.stop_all().await;
}

#[tokio::test]
async fn background_tasks_are_a_tasks_state_and_a_later_quit_mark_keeps_the_other_chats() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    let chat = server.chat();
    chat_in(&server, chat, "addtask", Some(ChatActivity::Busy)).await;
    let control = serpiff_server::ChatResumeControl::new();
    control.bind(Arc::clone(&server.service), Arc::clone(&server.hub));
    assert_eq!(control.mark(ChatResumeKind::Quit).await.unwrap(), 1);
    let quit = server.service.store().list_quit_chat_resumes().unwrap();
    assert_eq!(quit[0].resume.state, ChatResumeState::Tasks);
    // Quitting again with nothing going on leaves the earlier mark.
    let mut ws = server.connect_chat(chat).await;
    read_until(&mut ws, is("replayed")).await;
    send(&mut ws, json!({"type":"send","text":"cleartask"})).await;
    let (sid, hub) = (server.sid(), Arc::clone(&server.hub));
    wait_for("idle", move || {
        hub.activity(sid, chat) == Some(ChatActivity::Idle)
    })
    .await;
    assert_eq!(control.mark(ChatResumeKind::Quit).await.unwrap(), 0);
    assert_eq!(quit_rows(&server), [chat]);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn get_lists_only_the_quit_marks_that_can_be_resumed_and_drops_the_others() {
    let (server, [busy, permission, _], control) = three_chats().await;
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    let (hub, control) = after_restart(&server);
    let router = resumes_router(&server, &hub, control);

    let (status, body) = resumes_http(&router, "GET", None).await;
    assert_eq!(status, 200, "{body}");
    let chats = body["chats"].as_array().unwrap();
    assert_eq!(chats.len(), 2, "{body}");
    assert_eq!(chats[0]["chat_id"], busy.0);
    assert_eq!(chats[0]["session_id"], server.session_id);
    assert_eq!(chats[0]["state"], "answering");
    assert_eq!(chats[1]["chat_id"], permission.0);
    assert_eq!(chats[1]["state"], "permission");
    assert_eq!(chats[0]["session_name"], "feature");
    assert_eq!(chats[0]["repo"], "o/r");
    assert!(chats[0]["title"].is_null() || chats[0]["title"].is_string());
    assert!(chats[0]["created_at"].as_str().unwrap().ends_with('Z'));

    // The chat went on with another conversation: its mark is dropped by the next GET.
    server
        .service
        .store()
        .set_claude_chat_session_id(busy, Some("11111111-1111-1111-1111-111111111111"))
        .unwrap();
    let (_, body) = resumes_http(&router, "GET", None).await;
    let chats = body["chats"].as_array().unwrap();
    assert_eq!(chats.len(), 1, "{body}");
    assert_eq!(chats[0]["chat_id"], permission.0);
    assert_eq!(quit_rows(&server), [permission]);

    // A conversation with no transcript is dropped too.
    std::fs::remove_dir_all(server.home.path().join(".claude/projects")).unwrap();
    let (_, body) = resumes_http(&router, "GET", None).await;
    assert!(body["chats"].as_array().unwrap().is_empty(), "{body}");
    assert!(quit_rows(&server).is_empty());
    hub.stop_all().await;
}

#[tokio::test]
async fn get_is_empty_without_the_control_or_the_token() {
    let (server, _chats, control) = three_chats().await;
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    // The plain router has no control.
    let (status, body) = resumes_http(&server.router, "GET", None).await;
    assert_eq!(status, 200);
    assert!(body["chats"].as_array().unwrap().is_empty());
    assert_eq!(quit_rows(&server).len(), 2);
    // With the control, a request without the token is refused before the handler.
    let (hub, control) = after_restart(&server);
    let router = resumes_router(&server, &hub, control);
    let (status, _) = resumes_http_with(&router, "GET", None, false).await;
    assert_eq!(status, 401);
    assert_eq!(quit_rows(&server).len(), 2);
    hub.stop_all().await;
}

#[tokio::test]
async fn post_resumes_the_chosen_chats_with_the_quit_text_and_deletes_every_mark() {
    let (server, [busy, permission, _], control) = three_chats().await;
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    let starts_before = server.recorded("starts").lines().count();
    let (hub, control) = after_restart(&server);
    let router = resumes_router(&server, &hub, control);

    // A chat with no mark is ignored.
    let (status, body) = resumes_http(
        &router,
        "POST",
        Some(json!({"resume": [permission.0, 999_999]})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["resuming"], json!([permission.0]));
    assert!(quit_rows(&server).is_empty());
    wait_for("the chosen process", || {
        server
            .recorded("stdin")
            .contains("The app was quit and interrupted you.")
    })
    .await;
    let starts = server.recorded("starts");
    assert_eq!(starts.lines().count(), starts_before + 1, "{starts}");
    assert!(
        starts.contains(&format!(
            "--resume {}",
            conversation_of(&server, permission)
        )),
        "{starts}"
    );
    wait_for("the chat running", || {
        hub.activity(server.sid(), permission).is_some()
    })
    .await;
    assert!(hub.activity(server.sid(), busy).is_none());
    // The marks are gone: another GET lists nothing.
    let (_, body) = resumes_http(&router, "GET", None).await;
    assert!(body["chats"].as_array().unwrap().is_empty());
    hub.stop_all().await;
}

#[tokio::test]
async fn post_with_nothing_chosen_only_deletes_the_marks_and_needs_the_token() {
    let (server, _chats, control) = three_chats().await;
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    let starts_before = server.recorded("starts").lines().count();
    let (hub, control) = after_restart(&server);
    let router = resumes_router(&server, &hub, control);
    let (status, body) = resumes_http(&router, "POST", Some(json!({"resume": []}))).await;
    assert_eq!(status, 200);
    assert_eq!(body["resuming"], json!([]));
    assert!(quit_rows(&server).is_empty());
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(server.recorded("starts").lines().count(), starts_before);
    // Without the token (401), and on a server with no startup token (403) the marks stay.
    let (status, _) = resumes_http_with(&router, "POST", Some(json!({"resume": []})), false).await;
    assert_eq!(status, 401);
    let (_, control) = after_restart(&server);
    let tokenless = serpiff_server::app_with_chat_resume(
        Arc::clone(&server.service),
        None,
        Arc::clone(&hub),
        Arc::new(control),
    );
    control_marks_again(&server).await;
    let (status, body) =
        resumes_http_with(&tokenless, "POST", Some(json!({"resume": []})), false).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["code"], "token_required");
    assert_eq!(quit_rows(&server).len(), 2);
    hub.stop_all().await;
}

/// Puts a quit mark on the first two chats again (after a POST deleted them).
async fn control_marks_again(server: &Server) {
    let chats = server
        .service
        .store()
        .list_claude_chats(server.sid())
        .unwrap();
    for chat in chats.iter().take(2) {
        server
            .service
            .store()
            .put_chat_resumes(&[ChatResume {
                chat_id: chat.id,
                claude_session_id: conversation_of(server, chat.id),
                model: "opus".to_string(),
                mode: "default".to_string(),
                prompt: "x".to_string(),
                kind: ChatResumeKind::Quit,
                state: ChatResumeState::Answering,
                effort: "medium".to_string(),
            }])
            .unwrap();
    }
}

#[tokio::test]
async fn a_quit_resume_refused_with_session_running_is_not_retried() {
    let (server, [busy, ..], control) = three_chats().await;
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    let id = conversation_of(&server, busy);
    let registry = server.home.path().join(".claude/sessions");
    std::fs::create_dir_all(&registry).unwrap();
    std::fs::write(
        registry.join("1.json"),
        json!({"pid": std::process::id(), "sessionId": id}).to_string(),
    )
    .unwrap();
    let (hub, control) = after_restart(&server);
    // A long wait between tries would hang a retry.
    let control = control.with_retry_delay(Duration::from_secs(600));
    let (started, handles) = control.resume_chosen(true, &[busy]).await;
    assert_eq!(started, [busy]);
    let done = tokio::time::timeout(Duration::from_secs(10), resumed(handles))
        .await
        .expect("no retry");
    assert_eq!(done, [false]);
    hub.stop_all().await;
}

#[tokio::test]
async fn post_without_the_agreement_only_deletes_the_marks() {
    let (server, [busy, ..], control) = three_chats().await;
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    let (hub, control) = after_restart(&server);
    let (started, handles) = control.resume_chosen(false, &[busy]).await;
    assert!(started.is_empty() && handles.is_empty());
    assert!(quit_rows(&server).is_empty());
    assert!(control.list_resumable(false).await.is_empty());
    hub.stop_all().await;
}

#[tokio::test]
async fn get_drops_a_mark_whose_worktree_is_gone_and_one_whose_transcript_went_after_an_attach() {
    let (server, [busy, permission, _], control) = three_chats().await;
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    let (hub, control) = after_restart(&server);
    let control = Arc::new(control);
    let router = serpiff_server::app_with_chat_resume(
        Arc::clone(&server.service),
        Some("tok".to_string()),
        Arc::clone(&hub),
        Arc::clone(&control),
    );
    // A page attaches to `busy`: the hub has the chat, with its history.
    let (mut ws, shutdown) = attach_through(&server, &hub, busy).await;
    read_until(&mut ws, is("replayed")).await;
    // Then its transcript goes: the hub's having the chat does not make it resumable.
    let id = conversation_of(&server, busy);
    let dir = serpiff_core::claude_chat::transcript::transcript_dir(
        server.home.path(),
        &server.worktree.canonicalize().unwrap(),
    );
    std::fs::remove_file(dir.join(format!("{id}.jsonl"))).unwrap();
    let (_, body) = resumes_http(&router, "GET", None).await;
    let chats = body["chats"].as_array().unwrap();
    assert_eq!(chats.len(), 1, "{body}");
    assert_eq!(chats[0]["chat_id"], permission.0);
    assert_eq!(quit_rows(&server), [permission]);
    // The worktree is gone: nothing can be resumed.
    std::fs::remove_dir_all(&server.worktree).unwrap();
    let (_, body) = resumes_http(&router, "GET", None).await;
    assert!(body["chats"].as_array().unwrap().is_empty(), "{body}");
    assert!(quit_rows(&server).is_empty());
    shutdown.cancel();
    hub.stop_all().await;
}

#[tokio::test]
async fn post_leaves_update_marks_and_resumes_with_the_marks_model_and_mode() {
    let (server, [busy, permission, idle], control) = three_chats().await;
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    let mark = |chat: ChatId, kind, model: &str, mode: &str| ChatResume {
        chat_id: chat,
        claude_session_id: conversation_of(&server, chat),
        model: model.to_string(),
        mode: mode.to_string(),
        prompt: "go on".to_string(),
        kind,
        state: ChatResumeState::Tasks,
        effort: "high".to_string(),
    };
    server
        .service
        .store()
        .put_chat_resumes(&[
            mark(busy, ChatResumeKind::Quit, "sonnet", "plan"),
            mark(idle, ChatResumeKind::Update, "opus", "default"),
        ])
        .unwrap();
    let (hub, control) = after_restart(&server);
    let router = resumes_router(&server, &hub, control);
    let (_, body) = resumes_http(&router, "POST", Some(json!({"resume": [busy.0, idle.0]}))).await;
    // Only the quit mark's chat starts; the update mark is not this route's.
    assert_eq!(body["resuming"], json!([busy.0]));
    assert!(!quit_rows(&server).contains(&permission));
    let left = server
        .service
        .store()
        .take_update_chat_resumes(600)
        .unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].chat_id, idle);
    wait_for("the process", || {
        server.recorded("starts").contains("--model sonnet")
    })
    .await;
    let starts = server.recorded("starts");
    assert!(starts.contains("--permission-mode plan"), "{starts}");
    // The mark's effort goes with the resume.
    assert!(starts.contains("--effort high"), "{starts}");
    hub.stop_all().await;
}

#[tokio::test]
async fn get_names_a_develop_worktree_by_its_directory_and_the_clone_by_its_branch() {
    let (server, [busy, ..], control) = three_chats().await;
    // (A Review session's name is checked in the first GET test above.)
    let store = server.service.store();
    store.set_session_develop(server.sid(), true).unwrap();
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    let (hub, control) = after_restart(&server);
    let router = resumes_router(&server, &hub, control);
    let (_, body) = resumes_http(&router, "GET", None).await;
    let dir = server
        .worktree
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert_eq!(body["chats"][0]["session_name"], dir.as_str(), "{body}");
    assert_eq!(body["chats"][0]["chat_id"], busy.0);

    // The repository's own clone as a Develop session is named by the branch it has out.
    let repo_path = server._dirs.lock().unwrap()[0].path().to_path_buf();
    let clone = server
        .service
        .create_session(serpiff_core::session::CreateSession {
            repo_id: store.get_session(server.sid()).unwrap().unwrap().repo_id,
            kind: SessionKind::LocalBranch {
                name: "main".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: Some(repo_path.clone()),
        })
        .unwrap();
    store.set_session_develop(clone.id, true).unwrap();
    let chat = store.insert_claude_chat(clone.id).unwrap();
    let id = "33333333-3333-3333-3333-333333333333";
    store.set_claude_chat_session_id(chat, Some(id)).unwrap();
    let cwd = repo_path.canonicalize().unwrap();
    let tdir = serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    std::fs::create_dir_all(&tdir).unwrap();
    let line = json!({"type":"user","cwd":cwd,"message":{"role":"user","content":"hi"}});
    std::fs::write(tdir.join(format!("{id}.jsonl")), line.to_string() + "\n").unwrap();
    store
        .put_chat_resumes(&[ChatResume {
            chat_id: chat,
            claude_session_id: id.to_string(),
            model: "opus".to_string(),
            mode: "default".to_string(),
            prompt: "go on".to_string(),
            kind: ChatResumeKind::Quit,
            state: ChatResumeState::Answering,
            effort: "medium".to_string(),
        }])
        .unwrap();
    let (_, body) = resumes_http(&router, "GET", None).await;
    let row = body["chats"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["chat_id"] == chat.0)
        .unwrap_or_else(|| panic!("{body}"));
    // The clone has `main` out.
    assert_eq!(row["session_name"], "main", "{body}");
    hub.stop_all().await;
}

#[tokio::test]
async fn post_does_not_resume_a_chat_the_hub_has_when_its_transcript_went() {
    let (server, [busy, ..], control) = three_chats().await;
    control.mark(ChatResumeKind::Quit).await.unwrap();
    server.hub.stop_all().await;
    let (hub, control) = after_restart(&server);
    // A page attached (the hub has the chat), then the transcript went; no GET in between.
    let (mut ws, shutdown) = attach_through(&server, &hub, busy).await;
    read_until(&mut ws, is("replayed")).await;
    let id = conversation_of(&server, busy);
    let dir = serpiff_core::claude_chat::transcript::transcript_dir(
        server.home.path(),
        &server.worktree.canonicalize().unwrap(),
    );
    std::fs::remove_file(dir.join(format!("{id}.jsonl"))).unwrap();
    let starts_before = server.recorded("starts").lines().count();
    let (started, handles) = control.resume_chosen(true, &[busy]).await;
    assert_eq!(started, [busy]);
    assert_eq!(resumed(handles).await, [false]);
    assert_eq!(server.recorded("starts").lines().count(), starts_before);
    shutdown.cancel();
    hub.stop_all().await;
}

// == Slash commands (docs/design.md §73, Issue #1316) ========================

fn command_names(event: &Value) -> Vec<String> {
    event["commands"]
        .as_array()
        .expect("a list")
        .iter()
        .map(|c| c["name"].as_str().unwrap().to_string())
        .collect()
}

async fn commands_server(script: &str, ttl: Duration, timeout: Duration) -> Server {
    commands_server_with_grace(script, ttl, timeout, Duration::from_secs(5)).await
}

async fn commands_server_with_grace(
    script: &str,
    ttl: Duration,
    timeout: Duration,
    grace: Duration,
) -> Server {
    let scripts = TempDir::new().unwrap();
    let command = write_script(scripts.path(), "claude", script);
    serve_command_full(
        Some("tok"),
        command.to_str().unwrap(),
        grace,
        scripts,
        None,
        None,
        None,
        Some((ttl, timeout)),
    )
    .await
}

fn launches(server: &Server) -> usize {
    server.recorded("launches").lines().count()
}

#[tokio::test]
async fn list_commands_asks_a_throwaway_claude_before_any_start_and_callers_share_one() {
    let server = commands_server(COMMANDS_CLAUDE, Duration::from_secs(300), TIMEOUT).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    // Twice at once: one process answers both.
    send(&mut ws, json!({"type":"list_commands"})).await;
    send(&mut ws, json!({"type":"list_commands"})).await;
    let first = next_event(&mut ws).await;
    let second = next_event(&mut ws).await;
    for event in [&first, &second] {
        assert_eq!(event["type"], "commands");
        // `__` names are left out.
        assert_eq!(command_names(event), ["code-review", "docx"]);
    }
    assert_eq!(
        first["commands"][0],
        json!({"name":"code-review","description":"Review (user)","argument_hint":"[level]","aliases":["review"]})
    );
    assert_eq!(
        first["commands"][1],
        json!({"name":"docx","description":"Word","argument_hint":"","aliases":[]})
    );
    assert_eq!(launches(&server), 1);
    // Started in the worktree, with the throwaway's arguments only.
    let argv = server.recorded("argv");
    let cwd = server.worktree.canonicalize().unwrap();
    assert!(argv.contains(&format!("cwd={}", cwd.display())), "{argv}");
    for arg in [
        "-p",
        "--verbose",
        "--settings",
        r#"{"disableAllHooks":true}"#,
    ] {
        assert!(argv.lines().any(|l| l == arg), "{arg} in {argv}");
    }
    assert!(!argv.contains("--resume") && !argv.contains("--permission-mode"));
    // The process was ended and waited for.
    wait_until_dead(server.pid()).await;
    // Within the time it is not asked again, with a connection that has
    // started a conversation too.
    start(&mut ws).await;
    read_until(&mut ws, is("started")).await;
    send(&mut ws, json!({"type":"list_commands"})).await;
    let third = read_until(&mut ws, is("commands")).await;
    assert_eq!(
        command_names(third.last().unwrap()),
        ["code-review", "docx"]
    );
    // The chat's own claude (it has no `--settings`) is not counted.
    assert_eq!(launches(&server), 1);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_commands_are_asked_again_after_their_time() {
    let server = commands_server(COMMANDS_CLAUDE, Duration::from_millis(300), TIMEOUT).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(&mut ws, json!({"type":"list_commands"})).await;
    read_until(&mut ws, is("commands")).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    send(&mut ws, json!({"type":"list_commands"})).await;
    read_until(&mut ws, is("commands")).await;
    assert_eq!(launches(&server), 2);
}

#[tokio::test]
async fn a_failed_ask_is_null_is_killed_and_is_not_remembered() {
    let server = commands_server(
        MUTE_COMMANDS_CLAUDE,
        Duration::from_secs(300),
        Duration::from_millis(400),
    )
    .await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(&mut ws, json!({"type":"list_commands"})).await;
    let event = read_until(&mut ws, is("commands")).await.pop().unwrap();
    assert_eq!(event, json!({"type":"commands","commands":null}));
    // Killed, not left behind.
    wait_until_dead(server.pid()).await;
    // Asked again by the next one.
    send(&mut ws, json!({"type":"list_commands"})).await;
    let event = read_until(&mut ws, is("commands")).await.pop().unwrap();
    assert_eq!(event["commands"], Value::Null);
    assert_eq!(launches(&server), 2);
}

#[tokio::test]
async fn a_missing_claude_gives_null() {
    let scripts = TempDir::new().unwrap();
    let server = serve_command(
        Some("tok"),
        "/nonexistent/claude-for-commands",
        Duration::from_secs(5),
        scripts,
    )
    .await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(&mut ws, json!({"type":"list_commands"})).await;
    let event = read_until(&mut ws, is("commands")).await.pop().unwrap();
    assert_eq!(event["commands"], Value::Null);
}

#[tokio::test]
async fn commands_changed_replaces_the_commands_and_reaches_every_chat_of_the_worktree() {
    let server = commands_server(COMMANDS_CLAUDE, Duration::from_secs(300), TIMEOUT).await;
    let (first, second) = (server.chat(), server.add_chat().await);
    let mut a = server.connect_chat(first).await;
    let mut b = server.connect_chat(second).await;
    read_until(&mut a, is("replayed")).await;
    read_until(&mut b, is("replayed")).await;
    send(&mut b, json!({"type":"list_commands"})).await;
    read_until(&mut b, is("commands")).await;
    assert_eq!(launches(&server), 1);

    // A's conversation tells new commands: both connections are sent them.
    start(&mut a).await;
    read_until(&mut a, is("started")).await;
    send(&mut a, json!({"type":"send","text":"changecmds"})).await;
    let seen_by_a = read_until(&mut a, is("result")).await;
    let on_a = seen_by_a.iter().find(|e| e["type"] == "commands").unwrap();
    assert_eq!(command_names(on_a), ["fresh"]);
    let on_b = read_until(&mut b, is("commands")).await.pop().unwrap();
    assert_eq!(command_names(&on_b), ["fresh"]);

    // It is not kept for a replay.
    let mut again = server.connect_chat(first).await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert!(replay.iter().all(|e| e["type"] != "commands"), "{replay:?}");

    // And it is the worktree's list now, with no new process.
    send(&mut b, json!({"type":"list_commands"})).await;
    let listed = read_until(&mut b, is("commands")).await.pop().unwrap();
    assert_eq!(command_names(&listed), ["fresh"]);
    assert_eq!(launches(&server), 1);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn an_answer_in_the_meantime_from_a_conversation_beats_the_fetch() {
    let server = commands_server(COMMANDS_CLAUDE, Duration::from_secs(300), TIMEOUT).await;
    let (first, second) = (server.chat(), server.add_chat().await);
    let mut a = server.connect_chat(first).await;
    let mut b = server.connect_chat(second).await;
    read_until(&mut a, is("replayed")).await;
    read_until(&mut b, is("replayed")).await;
    start(&mut a).await;
    read_until(&mut a, is("started")).await;
    // The fetch answers after two seconds; the conversation tells its
    // commands before that.
    send(&mut b, json!({"type":"list_commands"})).await;
    send(&mut a, json!({"type":"send","text":"changecmds"})).await;
    // The broadcast, then the answer to the asking: both the newer list.
    for _ in 0..2 {
        let event = read_until(&mut b, is("commands")).await.pop().unwrap();
        assert_eq!(command_names(&event), ["fresh"]);
    }
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_answer_comes_before_a_stubborn_process_is_ended_and_a_kill_takes_its_children() {
    let server = commands_server_with_grace(
        STUBBORN_COMMANDS_CLAUDE,
        Duration::from_secs(300),
        TIMEOUT,
        Duration::from_secs(6),
    )
    .await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    let asked = std::time::Instant::now();
    send(&mut ws, json!({"type":"list_commands"})).await;
    let event = read_until(&mut ws, is("commands")).await.pop().unwrap();
    assert_eq!(command_names(&event), ["one"]);
    assert!(
        asked.elapsed() < Duration::from_secs(4),
        "the answer waited for the grace"
    );
    let (pid, child) = (server.pid(), server.child());
    assert!(
        process_alive(pid),
        "not ended yet: it ignores the end of stdin"
    );
    // Killed after the grace, with what it started.
    wait_until_dead(pid).await;
    wait_until_dead(child).await;
}

#[tokio::test]
async fn stopping_the_hub_ends_a_process_that_is_asking_with_its_children() {
    let server = commands_server(MUTE_COMMANDS_CLAUDE, Duration::from_secs(300), TIMEOUT).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(&mut ws, json!({"type":"list_commands"})).await;
    wait_for("the asking process", || {
        launches(&server) == 1 && !server.recorded("child").trim().is_empty()
    })
    .await;
    let (pid, child) = (server.pid(), server.child());
    server.hub.stop_all().await;
    wait_until_dead(pid).await;
    wait_until_dead(child).await;
}

#[tokio::test]
async fn stopping_the_session_ends_a_process_that_is_asking_in_its_worktree() {
    let server = commands_server(MUTE_COMMANDS_CLAUDE, Duration::from_secs(300), TIMEOUT).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(&mut ws, json!({"type":"list_commands"})).await;
    wait_for("the asking process", || {
        launches(&server) == 1 && !server.recorded("child").trim().is_empty()
    })
    .await;
    let (pid, child) = (server.pid(), server.child());
    server.hub.stop_session(server.sid()).await;
    wait_until_dead(pid).await;
    wait_until_dead(child).await;
}

#[tokio::test]
async fn list_commands_of_a_connection_whose_worktree_is_not_the_sessions_is_null_and_stays_open() {
    let server = commands_server(COMMANDS_CLAUDE, Duration::from_secs(300), TIMEOUT).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    // The session's worktree is somewhere else now.
    server
        .service
        .store()
        .set_session_worktree_path(server.sid(), &server.worktree.join("elsewhere"))
        .unwrap();
    for _ in 0..2 {
        send(&mut ws, json!({"type":"list_commands"})).await;
        let event = read_until(&mut ws, is("commands")).await.pop().unwrap();
        assert_eq!(event, json!({"type":"commands","commands":null}));
    }
    // Nothing was started.
    assert_eq!(launches(&server), 0);
}

#[tokio::test]
async fn a_stopped_session_starts_no_process_for_list_commands() {
    let server = commands_server(COMMANDS_CLAUDE, Duration::from_secs(300), TIMEOUT).await;
    let cwd = server.worktree.clone();
    server.hub.stop_session(server.sid()).await;
    let commands = server
        .hub
        .commands(server.sid(), &cwd, "/nonexistent/claude")
        .await;
    assert!(commands.is_none());
    assert_eq!(launches(&server), 0);
}

// == Effort (docs/design.md §47 "エフォート", Issue #1345) =====================

fn set_effort(effort: &str) -> Value {
    json!({"type":"set_effort","effort":effort})
}

/// Says `init` after the first line it is given (`first`) and records the others (`rest`); it
/// answers `initialize` with an error and every other line with `init` and a result.
const ORDER_CLAUDE: &str = r##"
D='@D@'
IFS= read -r line
printf '%s\n' "$line" > "$D/first"
RESULT='{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.1,"result":"ok"}'
INIT='{"type":"system","subtype":"init","session_id":"order","model":"m","permissionMode":"default","cwd":"/x"}'
printf '%s\n' "$INIT" "$RESULT"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$D/rest"
  case "$line" in
    *'"subtype":"initialize"'*)
      id=$(printf '%s' "$line" | sed 's/.*"request_id":"\([^"]*\)".*/\1/')
      printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"error\",\"request_id\":\"$id\",\"error\":\"nope\"}}" ;;
    *) printf '%s\n' "$INIT" "$RESULT" ;;
  esac
done
"##;

/// One line: the fake prints it as it is.
const MODELS_JSON: &str = r#"{"models":[
  {"value":"opus","resolvedModel":"claude-opus-5-5","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
  {"value":"sonnet","resolvedModel":"claude-sonnet-4-6","supportsEffort":true,"supportedEffortLevels":["low","medium","high","max"]},
  {"value":"claude-haiku-4-5-20251001","resolvedModel":"claude-haiku-4-5-20251001"},
  {"nameless":true}
]}"#;

/// A server whose fake `claude` answers `initialize` with `MODELS_JSON`.
async fn serve_with_models() -> Server {
    let scripts = TempDir::new().unwrap();
    std::fs::write(
        scripts.path().join("models.json"),
        MODELS_JSON.replace('\n', ""),
    )
    .unwrap();
    let command = write_script(scripts.path(), "claude", FAKE_CLAUDE);
    serve_command(
        Some("tok"),
        command.to_str().unwrap(),
        Duration::from_secs(5),
        scripts,
    )
    .await
}

fn argv_after(server: &Server, flag: &str) -> Option<String> {
    let argv = server.recorded("argv");
    let args: Vec<&str> = argv.lines().collect();
    args.iter()
        .position(|a| *a == flag)
        .map(|i| args[i + 1].to_string())
}

#[tokio::test]
async fn start_passes_the_effort_and_a_missing_one_is_medium() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    assert_eq!(argv_after(&server, "--effort").as_deref(), Some("medium"));
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","effort":"max"}),
    )
    .await;
    wait_for("the new process", || {
        argv_after(&server, "--effort").as_deref() == Some("max")
    })
    .await;
    let replayed = read_until(&mut ws, is("init")).await;
    assert!(replayed.iter().any(|e| e["type"] == "started"));
    drop(ws);
    let mut ws = server.connect().await;
    let replayed = read_until(&mut ws, is("replayed")).await.pop().unwrap();
    assert_eq!(replayed["effort"], "max");

    // A bad value is refused and nothing is started.
    let before = server.pid();
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","effort":"bogus"}),
    )
    .await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["status"], 400);
    assert_eq!(error["code"], "invalid_request");
    assert_eq!(server.pid(), before);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn set_effort_is_written_checked_and_remembered() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    // No process yet.
    send(&mut ws, set_effort("high")).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(
        (error["status"].clone(), error["code"].clone()),
        (json!(409), json!("not_running"))
    );

    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, set_effort("bogus")).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["status"], 400);
    // The refusal is followed by the effort the server has.
    let after = next_event(&mut ws).await;
    assert_eq!(after, json!({"type":"effort","effort":"medium"}));
    send(&mut ws, set_effort("xhigh")).await;
    let settled = read_until(&mut ws, is("effort")).await.pop().unwrap();
    assert_eq!(settled["effort"], "xhigh");
    let log = server.recorded("stdin");
    assert!(
        log.contains(r#""subtype":"apply_flag_settings""#)
            && log.contains(r#""settings":{"effortLevel":"xhigh"}"#),
        "{log}"
    );
    assert!(!log.contains("bogus"));

    // The settled effort is not an event of the replay, `replayed` has it.
    drop(ws);
    let mut ws = server.connect().await;
    let replay = read_until(&mut ws, is("replayed")).await;
    assert!(replay.iter().all(|e| e["type"] != "effort"));
    assert_eq!(replay.last().unwrap()["effort"], "xhigh");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn effort_requests_are_counted_apart_from_model_and_mode() {
    let (events, replayed) = held_controls(&[
        set_model("failmodel"),
        set_effort("low"),
        set_mode("plan"),
        set_effort("max"),
        set_effort("high"),
    ])
    .await;
    // `max` fails (the held fake says so) while `high` still waits, so only
    // the error is told for it; the model's failure is the only one of its
    // kind, so the settled model follows it at once, and the mode's success
    // too. The efforts settle with the last answer.
    assert_eq!(
        types_of(&events),
        ["error", "model", "mode", "error", "effort"]
    );
    let told = told(&events);
    assert_eq!(told[4]["effort"], "high");
    assert_eq!(events.iter().filter(|e| e["type"] == "effort").count(), 1);
    assert_eq!(replayed["effort"], "high");
    assert_eq!(replayed["permission_mode"], "plan");
}

#[tokio::test]
async fn a_failed_set_effort_tells_the_old_effort() {
    let (events, replayed) = held_controls(&[set_effort("max")]).await;
    assert_eq!(types_of(&events), ["error", "effort"]);
    assert_eq!(told(&events)[1]["effort"], "medium");
    assert_eq!(replayed["effort"], "medium");

    // The later fails: the earlier one's effort stays, told once.
    let (events, replayed) = held_controls(&[set_effort("low"), set_effort("max")]).await;
    assert_eq!(types_of(&events), ["error", "effort"]);
    assert_eq!(told(&events)[1]["effort"], "low");
    assert_eq!(replayed["effort"], "low");

    // The earlier fails: only the later one's answer tells the effort.
    let (events, _) = held_controls(&[set_effort("max"), set_effort("low")]).await;
    assert_eq!(types_of(&events), ["error", "effort"]);
    assert_eq!(told(&events)[1]["effort"], "low");
}

#[tokio::test]
async fn a_branch_keeps_the_effort() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "earlier question");
    let mut ws = server.connect().await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","effort":"low","resume":{"session_id":"sess-1","fork":true}}),
    )
    .await;
    let events = read_until(&mut ws, is("history")).await;
    let kinds = kinds(&events);
    assert_eq!(
        &kinds[kinds.len() - 5..],
        ["started", "model", "mode", "effort", "history"],
        "{kinds:?}"
    );
    assert_eq!(events[events.len() - 2]["effort"], "low");
    wait_for("the process", || {
        argv_after(&server, "--effort").as_deref() == Some("low")
    })
    .await;
    let argv = server.recorded("argv");
    assert!(argv.contains("--resume\nsess-1\n--fork-session"), "{argv}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_rewind_restarts_with_the_conversations_effort() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","effort":"high"}),
    )
    .await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain("fake-session", CHAIN);
    // Changed in the conversation: that is what the restart has.
    send(&mut ws, set_effort("xhigh")).await;
    read_until(&mut ws, is("effort")).await;
    std::fs::remove_file(server.scripts.path().join("argv")).unwrap();
    send(&mut ws, rewind("u-two", true, false)).await;
    let events = read_until(&mut ws, is("rewound")).await;
    let told: Vec<&Value> = events.iter().filter(|e| e["type"] == "effort").collect();
    assert_eq!(told.len(), 1, "{events:?}");
    assert_eq!(told[0]["effort"], "xhigh");
    wait_for("the restarted process", || {
        argv_after(&server, "--resume-session-at").is_some()
            && argv_after(&server, "--effort").as_deref() == Some("xhigh")
    })
    .await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_rewind_restarts_with_the_chosen_model_not_the_one_init_reported() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    // `init` says `fake-model`; the user chose `opus[1m]`.
    send(
        &mut ws,
        json!({"type":"start","model":"opus[1m]","mode":"default"}),
    )
    .await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain("fake-session", CHAIN);
    std::fs::remove_file(server.scripts.path().join("argv")).unwrap();
    send(&mut ws, rewind("u-two", true, false)).await;
    let events = read_until(&mut ws, is("rewound")).await;
    let told: Vec<&Value> = events.iter().filter(|e| e["type"] == "model").collect();
    assert!(!told.is_empty(), "{events:?}");
    assert_eq!(told[0]["model"], "opus[1m]", "{events:?}");
    wait_for("the restarted process", || {
        server.recorded("argv").contains("--resume-session-at")
    })
    .await;
    assert_eq!(argv_after(&server, "--model").as_deref(), Some("opus[1m]"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_process_started_only_to_rewind_files_has_the_chosen_model() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus[1m]","mode":"default"}),
    )
    .await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain("fake-session", CHAIN);
    end_keeping_the_conversation(&server, &mut ws).await;
    std::fs::remove_file(server.scripts.path().join("argv")).unwrap();
    send(&mut ws, rewind("u-two", false, true)).await;
    read_until(&mut ws, is("rewound")).await;
    assert_eq!(argv_after(&server, "--model").as_deref(), Some("opus[1m]"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_process_started_only_to_rewind_files_has_the_effort_too() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","effort":"low"}),
    )
    .await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain("fake-session", CHAIN);
    wait_for("the conversation's request", || {
        server.recorded("initialize").lines().count() == 1
    })
    .await;
    // The process is gone, the conversation stays.
    end_keeping_the_conversation(&server, &mut ws).await;
    std::fs::remove_file(server.scripts.path().join("argv")).unwrap();
    send(&mut ws, rewind("u-two", false, true)).await;
    read_until(&mut ws, is("rewound")).await;
    assert_eq!(argv_after(&server, "--effort").as_deref(), Some("low"));
    // The process that only rewound the files is not asked for the models.
    assert_eq!(server.recorded("initialize").lines().count(), 1);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_hub_writes_initialize_once_and_only_after_the_first_init() {
    let server = serve_with(Some("tok"), ORDER_CLAUDE, Duration::from_secs(5)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"one"})).await;
    read_until(&mut ws, is("result")).await;
    // What the process was given first is the message, not the request.
    wait_for("the first line", || !server.recorded("first").is_empty()).await;
    assert!(server.recorded("first").contains(r#""type":"user""#));
    wait_for("the request", || {
        server
            .recorded("rest")
            .contains(r#""subtype":"initialize""#)
    })
    .await;
    // `init` comes with every turn, the request only after the first.
    send(&mut ws, json!({"type":"send","text":"two"})).await;
    read_until(&mut ws, is("result")).await;
    send(&mut ws, json!({"type":"send","text":"three"})).await;
    read_until(&mut ws, is("result")).await;
    let rest = server.recorded("rest");
    assert_eq!(
        rest.matches(r#""subtype":"initialize""#).count(),
        1,
        "{rest}"
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_failed_initialize_changes_nothing_for_the_conversation_and_is_not_told() {
    // `ORDER_CLAUDE` answers `initialize` with an error.
    let server = serve_with(Some("tok"), ORDER_CLAUDE, Duration::from_secs(5)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"one"})).await;
    let mut seen = read_until(&mut ws, is("result")).await;
    wait_for("the request", || {
        server
            .recorded("rest")
            .contains(r#""subtype":"initialize""#)
    })
    .await;
    send(&mut ws, json!({"type":"send","text":"two"})).await;
    seen.extend(read_until(&mut ws, is("result")).await);
    assert!(
        seen.iter()
            .all(|e| e["type"] != "error" && e["type"] != "models"),
        "{seen:?}"
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn an_answer_without_models_tells_nothing() {
    // The plain fake answers `initialize` with `{}`.
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    let seen = read_until(&mut ws, is("result")).await;
    wait_for("the request", || {
        server.recorded("initialize").contains("initialize")
    })
    .await;
    assert!(seen.iter().all(|e| e["type"] != "models"));
    drop(ws);
    let mut ws = server.connect().await;
    let replay = read_until(&mut ws, is("replayed")).await;
    assert!(replay.iter().all(|e| e["type"] != "models"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_models_are_told_after_the_first_init_and_to_a_later_connection_after_replayed() {
    let server = serve_with_models().await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    let seen = read_until(&mut ws, is("models")).await;
    let models = seen.last().unwrap();
    assert_eq!(
        models["models"],
        json!([
            {"value":"opus","resolved_model":"claude-opus-5-5","effort_levels":["low","medium","high","xhigh","max"]},
            {"value":"sonnet","resolved_model":"claude-sonnet-4-6","effort_levels":["low","medium","high","max"]},
            {"value":"claude-haiku-4-5-20251001","resolved_model":"claude-haiku-4-5-20251001","effort_levels":[]},
        ])
    );
    // Only the first `init` asks.
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(
        server.recorded("initialize").lines().count(),
        1,
        "{}",
        server.recorded("initialize")
    );

    // Not kept in the events: a connection made later is told after `replayed`, and nothing
    // else comes between.
    drop(ws);
    let mut ws = server.connect().await;
    let replay = read_until(&mut ws, is("models")).await;
    let kinds = kinds(&replay);
    assert_eq!(
        &kinds[kinds.len() - 2..],
        ["replayed", "models"],
        "{kinds:?}"
    );
    assert_eq!(replay.iter().filter(|e| e["type"] == "models").count(), 1);
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn the_models_are_shared_by_every_chat() {
    let server = serve_with_models().await;
    let second = server
        .service
        .store()
        .add_claude_chat(server.sid())
        .unwrap();
    // The second chat is connected, with no process, when the first one's process answers.
    let mut other = server.connect_chat(second).await;
    let replayed = read_until(&mut other, is("replayed")).await;
    assert!(replayed.iter().all(|e| e["type"] != "models"));
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("models")).await;
    let told = read_until(&mut other, is("models")).await.pop().unwrap();
    assert_eq!(told["models"][0]["value"], "opus");
    // A chat connected afterwards, which has never run, is told on connecting.
    drop(other);
    let mut other = server.connect_chat(second).await;
    let seen = read_until(&mut other, is("models")).await;
    let kinds = kinds(&seen);
    assert_eq!(
        &kinds[kinds.len() - 2..],
        ["replayed", "models"],
        "{kinds:?}"
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn an_alias_an_environment_variable_moved_is_put_back_from_the_first_init() {
    // `haiku` is Haiku 4.5 here: the list has no `haiku`, `init` names the version.
    let scripts = TempDir::new().unwrap();
    std::fs::write(
        scripts.path().join("models.json"),
        MODELS_JSON.replace('\n', ""),
    )
    .unwrap();
    std::fs::write(
        scripts.path().join("init_model"),
        "claude-haiku-4-5-20251001[1m]",
    )
    .unwrap();
    let command = write_script(scripts.path(), "claude", FAKE_CLAUDE);
    let server = serve_command(
        Some("tok"),
        command.to_str().unwrap(),
        Duration::from_secs(5),
        scripts,
    )
    .await;
    let mut ws = server.connect().await;
    send(
        &mut ws,
        json!({"type":"start","model":"haiku","mode":"default"}),
    )
    .await;
    let seen = read_until(&mut ws, is("models")).await;
    let models = seen.last().unwrap()["models"].as_array().unwrap().clone();
    assert_eq!(models.len(), 4, "{models:?}");
    assert_eq!(
        models[3],
        json!({"value":"haiku","resolved_model":"claude-haiku-4-5-20251001","effort_levels":[]})
    );
    // The alias that is in the list is not copied, and a full name is not an alias.
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default"}),
    )
    .await;
    read_until(&mut ws, is("init")).await;
    send(
        &mut ws,
        json!({"type":"start","model":"claude-sonnet-4-6","mode":"default"}),
    )
    .await;
    read_until(&mut ws, is("init")).await;
    wait_for("the third process's request", || {
        server.recorded("initialize").lines().count() >= 3
    })
    .await;
    drop(ws);
    let mut ws = server.connect().await;
    let seen = read_until(&mut ws, is("models")).await;
    let values: Vec<&str> = seen.last().unwrap()["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["value"].as_str().unwrap())
        .collect();
    assert_eq!(
        values,
        ["opus", "sonnet", "claude-haiku-4-5-20251001", "haiku"]
    );
    server.hub.stop_session(server.sid()).await;
}

/// Answers `initialize` at once, with the models too.
const MODELS_COMMANDS_CLAUDE: &str = r##"
D='@D@'
echo x >> "$D/launches"
while IFS= read -r line; do
  printf '%s\n' '{"type":"control_response","response":{"subtype":"success","request_id":"serpiff-commands","response":{"commands":[{"name":"one","description":"d"}],"models":[{"value":"fable","resolvedModel":"claude-fable-5-1","supportsEffort":true}]}}}'
done
"##;

#[tokio::test]
async fn the_commands_fetch_tells_the_models_too() {
    let server = commands_server(MODELS_COMMANDS_CLAUDE, Duration::from_secs(300), TIMEOUT).await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(&mut ws, json!({"type":"list_commands"})).await;
    let seen = read_until(&mut ws, is("commands")).await;
    let models = if seen.iter().any(|e| e["type"] == "models") {
        seen.iter().find(|e| e["type"] == "models").unwrap().clone()
    } else {
        read_until(&mut ws, is("models")).await.pop().unwrap()
    };
    assert_eq!(
        models["models"],
        json!([{"value":"fable","resolved_model":"claude-fable-5-1","effort_levels":["low","medium","high","xhigh","max"]}])
    );
    // Asked again, the commands come from the cache and nothing new is told.
    send(&mut ws, json!({"type":"list_commands"})).await;
    let again = read_until(&mut ws, is("commands")).await;
    assert!(again.iter().all(|e| e["type"] != "models"), "{again:?}");
    assert_eq!(launches(&server), 1);
    // A connection made later is told the list after `replayed`.
    drop(ws);
    let mut ws = server.connect().await;
    let seen = read_until(&mut ws, is("models")).await;
    let kinds = kinds(&seen);
    assert_eq!(
        &kinds[kinds.len() - 2..],
        ["replayed", "models"],
        "{kinds:?}"
    );
}

#[tokio::test]
async fn the_effort_is_null_until_a_conversation_begins_and_again_after_a_stop() {
    let server = serve(Some("tok")).await;
    let replayed = |events: Vec<Value>| events.last().unwrap()["effort"].clone();
    let mut ws = server.connect().await;
    assert!(replayed(read_until(&mut ws, is("replayed")).await).is_null());
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","effort":"high"}),
    )
    .await;
    read_until(&mut ws, is("init")).await;
    drop(ws);
    let mut ws = server.connect().await;
    assert_eq!(replayed(read_until(&mut ws, is("replayed")).await), "high");
    // A new conversation does not have the earlier one's effort: it is the default unless named.
    send(&mut ws, json!({"type":"stop"})).await;
    read_until(&mut ws, is("stopped")).await;
    drop(ws);
    let mut ws = server.connect().await;
    assert!(replayed(read_until(&mut ws, is("replayed")).await).is_null());
    std::fs::remove_file(server.scripts.path().join("argv")).unwrap();
    start(&mut ws).await;
    wait_for("the new process", || {
        argv_after(&server, "--effort").as_deref() == Some("medium")
    })
    .await;
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_conversation_only_restored_after_a_restart_has_no_effort() {
    let server = serve(Some("tok")).await;
    server.write_transcript("sess-1", "first words");
    server
        .service
        .store()
        .set_claude_chat_session_id(server.chat(), Some("sess-1"))
        .unwrap();
    let mut ws = server.connect().await;
    let replay = read_until(&mut ws, is("replayed")).await;
    let last = replay.last().unwrap();
    assert_eq!(last["session_id"], "sess-1");
    assert!(last["effort"].is_null(), "{last}");
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_mark_keeps_the_effort_set_during_the_conversation() {
    let server = serve(Some("tok")).await;
    server
        .service
        .store()
        .set_ui_language(serpiff_i18n::UiLanguage::En)
        .unwrap();
    let mut ws = server.connect().await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, set_effort("xhigh")).await;
    read_until(&mut ws, is("effort")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    let (sid, chat, hub) = (server.sid(), server.chat(), Arc::clone(&server.hub));
    wait_for("the chat to be answering", move || {
        hub.activity(sid, chat) == Some(ChatActivity::Busy)
    })
    .await;
    let control = serpiff_server::ChatResumeControl::new();
    control.bind(Arc::clone(&server.service), Arc::clone(&server.hub));
    assert_eq!(control.mark(ChatResumeKind::Update).await.unwrap(), 1);
    let marks = server
        .service
        .store()
        .take_update_chat_resumes(600)
        .unwrap();
    assert_eq!(marks.len(), 1);
    assert_eq!(marks[0].effort, "xhigh");
    server.hub.stop_session(server.sid()).await;
}

/// Takes `set_model` and `initialize` and says `init` (model `claude-haiku-4-5-20251001`) only
/// for a user message.
const LATE_MODEL_CLAUDE: &str = r##"
D='@D@'
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed 's/.*"request_id":"\([^"]*\)".*/\1/')
  case "$line" in
    *'"subtype":"set_model"'*)
      printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\"}}" ;;
    *'"subtype":"initialize"'*)
      printf '%s\n' "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":$(cat "$D/models.json")}}" ;;
    *'"type":"user"'*)
      printf '%s\n' '{"type":"system","subtype":"init","session_id":"lm","model":"claude-haiku-4-5-20251001","permissionMode":"default","cwd":"/x"}' \
        '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0.1,"result":"ok"}' ;;
  esac
done
"##;

#[tokio::test]
async fn a_model_chosen_before_the_first_init_decides_which_alias_is_learned() {
    let scripts = TempDir::new().unwrap();
    std::fs::write(
        scripts.path().join("models.json"),
        MODELS_JSON.replace('\n', ""),
    )
    .unwrap();
    let command = write_script(scripts.path(), "claude", LATE_MODEL_CLAUDE);
    let server = serve_command(
        Some("tok"),
        command.to_str().unwrap(),
        Duration::from_secs(5),
        scripts,
    )
    .await;
    let mut ws = server.connect().await;
    // Started as `opus`, then changed to `haiku` before the first message.
    start(&mut ws).await;
    send(&mut ws, set_model("haiku")).await;
    read_until(&mut ws, |e| e["type"] == "model" && e["model"] == "haiku").await;
    send(&mut ws, json!({"type":"send","text":"hi"})).await;
    let seen = read_until(&mut ws, is("models")).await;
    let values: Vec<&str> = seen.last().unwrap()["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["value"].as_str().unwrap())
        .collect();
    assert_eq!(
        values,
        ["opus", "sonnet", "claude-haiku-4-5-20251001", "haiku"]
    );
    server.hub.stop_session(server.sid()).await;
}

// == Bots (docs/design.md §76, Issue #1347) ===================================

const BOT_CONVERSATION: &str = "11111111-2222-4333-8444-555555555555";

impl Server {
    /// Makes a bot through the service (its folder is under the test's bots root).
    fn make_bot(&self, name: &str) -> (serpiff_core::store::BotRecord, ChatId) {
        let made = self.service.create_bot(name, "Keeps notes.").unwrap();
        (made.bot, made.chat)
    }

    fn bot_dir(&self, bot: &serpiff_core::store::BotRecord) -> PathBuf {
        self.bots.join(&bot.folder)
    }

    /// `method uri` with an optional JSON body (and the token when `token`).
    async fn api(&self, method: &str, uri: &str, body: Option<Value>, token: bool) -> (u16, Value) {
        let mut request = Request::builder().method(method).uri(uri);
        if token {
            request = request.header("x-serpiff-token", "tok");
        }
        let body = match body {
            Some(body) => {
                request = request.header("content-type", "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let response = self
            .router
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    async fn try_connect_bot(
        &self,
        bot: i64,
        token: bool,
    ) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
        let query = if token { "?token=tok" } else { "" };
        let url = format!("ws://127.0.0.1:{}/api/bots/{bot}/claude{query}", self.port);
        let mut request = url.into_client_request().unwrap();
        request.headers_mut().insert(
            "Origin",
            format!("http://127.0.0.1:{}", self.port).parse().unwrap(),
        );
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(ws, _)| ws)
    }

    async fn connect_bot(&self, bot: i64) -> Ws {
        self.try_connect_bot(bot, true).await.expect("connect")
    }

    /// The lines of the fake `claude`'s `argv` (the first is `cwd=<dir>`).
    fn argv(&self) -> Vec<String> {
        self.recorded("argv").lines().map(str::to_string).collect()
    }
}

#[tokio::test]
async fn a_bots_start_gets_the_settings_and_a_prepared_folder() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    // The files serpiff keeps are made again or rewritten before the process starts.
    std::fs::write(dir.join("CLAUDE.md"), "stale").unwrap();
    std::fs::remove_file(dir.join("MEMORY.md")).unwrap();
    std::fs::remove_dir(dir.join("memory")).unwrap();
    std::fs::write(dir.join("SOUL.md"), "Mine.\n").unwrap();

    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;

    let argv = server.argv();
    assert_eq!(
        argv[0],
        format!("cwd={}", dir.canonicalize().unwrap().display())
    );
    let at = argv
        .iter()
        .position(|a| a == "--settings")
        .expect("--settings");
    assert_eq!(argv[at + 1], serpiff_core::bot::BOT_SETTINGS);
    assert!(!argv.iter().any(|a| a.starts_with("--append-system-prompt")));
    assert_eq!(
        std::fs::read_to_string(dir.join("CLAUDE.md")).unwrap(),
        serpiff_core::bot::claude_md()
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("SOUL.md")).unwrap(),
        "Mine.\n"
    );
    assert!(dir.join("MEMORY.md").is_file() && dir.join("memory").is_dir());

    // A session's process has no such argument.
    let mut session_ws = server.connect().await;
    read_until(&mut session_ws, is("replayed")).await;
    start(&mut session_ws).await;
    read_until(&mut session_ws, is("init")).await;
    assert!(!server.argv().iter().any(|a| a == "--settings"));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_bots_start_is_refused_when_its_folder_is_gone_or_a_link() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    let elsewhere = TempDir::new().unwrap();
    for linked in [false, true] {
        std::fs::remove_dir_all(&dir).ok();
        if linked {
            std::os::unix::fs::symlink(elsewhere.path(), &dir).unwrap();
        }
        let mut ws = server.connect_bot(bot.id.0).await;
        read_until(&mut ws, is("replayed")).await;
        start(&mut ws).await;
        let events = read_until(&mut ws, is("error")).await;
        let error = events.last().unwrap();
        assert_eq!(error["code"], "bot_folder_missing", "{error}");
        assert_eq!(error["status"], 409);
        // Nothing started, and nothing was made in its place.
        assert_eq!(server.recorded("argv"), "");
        assert_eq!(std::fs::read_dir(elsewhere.path()).unwrap().count(), 0);
        if !linked {
            assert!(!dir.exists());
        }
    }
}

#[tokio::test]
async fn a_bot_that_is_gone_closes_the_websocket_with_1011() {
    let server = serve(Some("tok")).await;
    let mut ws = server.try_connect_bot(999, true).await.expect("upgraded");
    let frame = next_close(&mut ws).await;
    assert_eq!(u16::from(frame.code), 1011);
}

#[tokio::test]
async fn the_bots_conversation_routes_need_the_startup_token() {
    let server = serve(None).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    for (method, uri) in [
        ("GET", format!("/api/bots/{id}/claude/sessions")),
        ("DELETE", format!("/api/bots/{id}/claude")),
    ] {
        let (code, body) = server.api(method, &uri, None, false).await;
        assert_eq!(
            (code, &body["code"]),
            (403, &json!("token_required")),
            "{uri}"
        );
    }
    match server.try_connect_bot(id, false).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status().as_u16(), 403);
        }
        other => panic!("expected an HTTP refusal, got {:?}", other.map(|_| ())),
    }
}

#[tokio::test]
async fn deleting_a_bot_stops_its_process_before_the_folder_goes() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid: u32 = server.recorded("pid").trim().parse().unwrap();
    assert!(process_alive(pid));

    let (code, body) = server
        .api(
            "DELETE",
            &format!("/api/bots/{}?remove_folder=1", bot.id.0),
            None,
            true,
        )
        .await;
    assert_eq!((code, body["notes"].clone()), (200, json!([])), "{body}");
    wait_until_dead(pid).await;
    assert!(!dir.exists());
    assert!(server.service.store().get_bot(bot.id).unwrap().is_none());
    assert!(
        server
            .service
            .store()
            .get_claude_chat(chat)
            .unwrap()
            .is_none()
    );
    let (code, _) = server
        .api("DELETE", &format!("/api/bots/{}", bot.id.0), None, true)
        .await;
    assert_eq!(code, 404);
}

#[tokio::test]
async fn deleting_a_bot_keeps_a_folder_that_is_not_ours() {
    let server = serve(Some("tok")).await;
    // Without the flag the folder stays.
    let (kept, _) = server.make_bot("Kept");
    let (code, body) = server
        .api("DELETE", &format!("/api/bots/{}", kept.id.0), None, true)
        .await;
    assert_eq!((code, body["notes"].clone()), (200, json!([])));
    assert!(server.bot_dir(&kept).join("CLAUDE.md").is_file());

    // The mark was removed by hand: the row goes, the folder stays, and it is told.
    let (plain, _) = server.make_bot("Plain");
    std::fs::write(server.bot_dir(&plain).join("CLAUDE.md"), "mine").unwrap();
    let (code, body) = server
        .api(
            "DELETE",
            &format!("/api/bots/{}?remove_folder=1", plain.id.0),
            None,
            true,
        )
        .await;
    assert_eq!((code, body["notes"].clone()), (200, json!(["not_managed"])));
    assert!(server.bot_dir(&plain).is_dir());
    assert!(server.service.store().get_bot(plain.id).unwrap().is_none());

    // A folder that became a link is never followed.
    let (linked, _) = server.make_bot("Linked");
    let target = TempDir::new().unwrap();
    std::fs::write(
        target.path().join("CLAUDE.md"),
        serpiff_core::bot::claude_md(),
    )
    .unwrap();
    let dir = server.bot_dir(&linked);
    std::fs::remove_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(target.path(), &dir).unwrap();
    let (code, body) = server
        .api(
            "DELETE",
            &format!("/api/bots/{}?remove_folder=1", linked.id.0),
            None,
            true,
        )
        .await;
    assert_eq!((code, body["notes"].clone()), (200, json!(["link"])));
    assert!(target.path().join("CLAUDE.md").is_file());
}

#[tokio::test]
async fn a_new_chat_ends_the_bots_conversation_and_keeps_its_folder() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some("conv-1"))
        .unwrap();
    store.set_claude_chat_title(chat, Some("talk")).unwrap();
    let (code, _) = server
        .api(
            "DELETE",
            &format!("/api/bots/{}/claude", bot.id.0),
            None,
            true,
        )
        .await;
    assert_eq!(code, 204);
    let row = server.record(chat).unwrap();
    assert_eq!((row.claude_session_id, row.title), (None, None));
    assert!(server.bot_dir(&bot).join("SOUL.md").is_file());
    let (code, _) = server
        .api("DELETE", "/api/bots/999/claude", None, true)
        .await;
    assert_eq!(code, 404);
}

#[tokio::test]
async fn the_bots_api_makes_lists_renames_and_checks_its_input() {
    let server = serve(Some("tok")).await;
    let post = |name: String, purpose: String| {
        let server = &server;
        async move {
            server
                .api(
                    "POST",
                    "/api/bots",
                    Some(json!({"name": name, "purpose": purpose})),
                    true,
                )
                .await
        }
    };
    // Characters are counted as Unicode characters, and the edges are trimmed.
    let (code, body) = post(
        "  日報  ".to_string(),
        " Writes the daily report. ".to_string(),
    )
    .await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(
        (body["name"].as_str(), body["folder"].as_str()),
        (Some("日報"), Some("bot"))
    );
    assert!(body["chat_id"].is_i64() && body["notes"] == json!([]));
    assert!(body["display"].as_str().unwrap().ends_with("/bot"));
    assert_eq!(
        std::fs::read_to_string(server.bots.join("bot/SOUL.md")).unwrap(),
        "Writes the daily report.\n"
    );
    let (code, body) = post("あ".repeat(64), "x".to_string()).await;
    assert_eq!((code, body["folder"].as_str()), (200, Some("bot-2")));
    for (name, purpose) in [
        ("あ".repeat(65), "x".to_string()),
        ("   ".to_string(), "x".to_string()),
        ("a\u{7}b".to_string(), "x".to_string()),
        ("ok".to_string(), "".to_string()),
        ("ok".to_string(), "p".repeat(1001)),
        ("ok".to_string(), "bell\u{7}".to_string()),
        ("two\nlines".to_string(), "x".to_string()),
        ("two\r\nlines".to_string(), "x".to_string()),
        ("tab\tname".to_string(), "x".to_string()),
    ] {
        let (code, _) = post(name.clone(), purpose).await;
        assert_eq!(code, 400, "{name:?}");
    }
    let (code, body) = post("p".repeat(64), "p".repeat(1000)).await;
    assert_eq!(code, 200, "{body}");
    // Line breaks are kept (\r\n as \n), blank lines are squeezed, so SOUL.md has one paragraph.
    let (code, body) = post(
        "multi".to_string(),
        "\r\nFirst\tline.\n\n \t \r\n\rSecond line.\n".to_string(),
    )
    .await;
    assert_eq!(code, 200, "{body}");
    let folder = body["folder"].as_str().unwrap();
    assert_eq!(
        std::fs::read_to_string(server.bots.join(folder).join("SOUL.md")).unwrap(),
        "First\tline.\nSecond line.\n"
    );
    // The same name in another case is taken, and nothing is left of the try.
    let before = std::fs::read_dir(&server.bots).unwrap().count();
    let (code, body) = post("ANN-x".to_string(), "x".to_string()).await;
    assert_eq!(code, 200, "{body}");
    let (code, body) = post("ann-X".to_string(), "x".to_string()).await;
    assert_eq!((code, body["code"].clone()), (409, json!("name_taken")));
    assert_eq!(std::fs::read_dir(&server.bots).unwrap().count(), before + 1);

    // The list has the rows' values.
    let (code, list) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(code, 200);
    let first = &list[0];
    assert_eq!(first["name"], "日報");
    assert!(first["claude"].is_null() && first["created_at"].is_string() && first["title"] == "");

    // Rename changes the name only.
    let id = first["id"].as_i64().unwrap();
    let (code, body) = server
        .api(
            "PATCH",
            &format!("/api/bots/{id}"),
            Some(json!({"name": "Daily report"})),
            true,
        )
        .await;
    assert_eq!(
        (code, body["name"].as_str(), body["folder"].as_str()),
        (200, Some("Daily report"), Some("bot"))
    );
    let (code, body) = server
        .api(
            "PATCH",
            &format!("/api/bots/{id}"),
            Some(json!({"name": "ANN-X"})),
            true,
        )
        .await;
    assert_eq!((code, body["code"].clone()), (409, json!("name_taken")));
    let (code, _) = server
        .api("PATCH", "/api/bots/999", Some(json!({"name": "x"})), true)
        .await;
    assert_eq!(code, 404);
}

#[tokio::test]
async fn making_a_bot_takes_over_a_folder_of_ours_and_refuses_others() {
    let server = serve(Some("tok")).await;
    let create = |name: &str| {
        let server = &server;
        let name = name.to_string();
        async move {
            server
                .api(
                    "POST",
                    "/api/bots",
                    Some(json!({"name": name, "purpose": "New purpose."})),
                    true,
                )
                .await
        }
    };
    // A folder with the mark: taken over, SOUL.md and MEMORY.md as they were.
    let ours = server.bots.join("old");
    std::fs::create_dir_all(&ours).unwrap();
    std::fs::write(ours.join("CLAUDE.md"), serpiff_core::bot::claude_md()).unwrap();
    std::fs::write(ours.join("SOUL.md"), "Old soul.\n").unwrap();
    std::fs::write(ours.join("MEMORY.md"), "2026-11-01 a fact\n").unwrap();
    let (code, body) = create("old").await;
    assert_eq!(
        (code, body["notes"].clone()),
        (200, json!(["folder_adopted"])),
        "{body}"
    );
    assert_eq!(
        std::fs::read_to_string(ours.join("SOUL.md")).unwrap(),
        "Old soul.\n"
    );
    assert_eq!(
        std::fs::read_to_string(ours.join("MEMORY.md")).unwrap(),
        "2026-11-01 a fact\n"
    );
    // Without the mark: refused, and untouched.
    let theirs = server.bots.join("mine");
    std::fs::create_dir_all(&theirs).unwrap();
    std::fs::write(theirs.join("CLAUDE.md"), "my own").unwrap();
    let (code, body) = create("mine").await;
    assert_eq!((code, body["code"].clone()), (409, json!("path_exists")));
    assert_eq!(
        std::fs::read_to_string(theirs.join("CLAUDE.md")).unwrap(),
        "my own"
    );
    assert!(!theirs.join("SOUL.md").exists());
    // A link in its place, even to a folder of ours: refused.
    std::os::unix::fs::symlink(&ours, server.bots.join("linked")).unwrap();
    let (code, body) = create("linked").await;
    assert_eq!((code, body["code"].clone()), (409, json!("path_exists")));
    // A file in its place.
    std::fs::write(server.bots.join("file"), "x").unwrap();
    let (code, body) = create("file").await;
    assert_eq!((code, body["code"].clone()), (409, json!("path_exists")));
    assert_eq!(server.service.store().list_bots().unwrap().len(), 1);
}

#[tokio::test]
async fn the_bots_root_itself_may_be_a_link() {
    let server = serve(Some("tok")).await;
    let real = TempDir::new().unwrap();
    let link = real.path().join("via-link");
    std::os::unix::fs::symlink(&server.bots, &link).unwrap();
    server.service.set_bots_root(link.join("bots"));
    let (code, body) = server
        .api(
            "POST",
            "/api/bots",
            Some(json!({"name": "Ann", "purpose": "x"})),
            true,
        )
        .await;
    assert_eq!(code, 200, "{body}");
    assert!(server.bots.join("bots/Ann/CLAUDE.md").is_file());
}

#[tokio::test]
async fn open_folder_runs_the_opener_on_the_folder() {
    let server = serve(Some("tok")).await;
    let opener = write_script(
        server.scripts.path(),
        "opener",
        "printf '%s\\n' \"$1\" > '@D@/opened'",
    );
    server
        .service
        .set_folder_opener(opener.display().to_string());
    let (bot, _) = server.make_bot("Ann");
    let uri = format!("/api/bots/{}/open-folder", bot.id.0);
    let (code, _) = server.api("POST", &uri, None, true).await;
    assert_eq!(code, 204);
    assert_eq!(
        server.recorded("opened").trim(),
        server.bot_dir(&bot).display().to_string()
    );
    // A folder that is gone is not opened.
    std::fs::remove_dir_all(server.bot_dir(&bot)).unwrap();
    let (code, body) = server.api("POST", &uri, None, true).await;
    assert_eq!(
        (code, body["code"].clone()),
        (409, json!("bot_folder_missing"))
    );
}

#[tokio::test]
async fn a_bot_mark_is_resumed_in_its_folder_with_the_settings() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    server
        .service
        .store()
        .set_ui_language(serpiff_i18n::UiLanguage::En)
        .unwrap();
    let (bot, chat) = server.make_bot("Ann");
    // The same number as the session's: only the owner tells them apart.
    assert_eq!(bot.id.0, server.sid().0);
    let dir = server.bot_dir(&bot);
    let cwd = dir.canonicalize().unwrap();
    // The transcript is there first; only the folder is missing or a link.
    let transcripts =
        serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    std::fs::create_dir_all(&transcripts).unwrap();
    let lines = [
        json!({"type":"user","cwd":cwd,"message":{"role":"user","content":"hello"}}),
        json!({"type":"assistant","cwd":cwd,"message":{"id":"h1","content":[{"type":"text","text":"hi"}]}}),
    ];
    let body: String = lines.iter().map(|l| l.to_string() + "\n").collect();
    std::fs::write(transcripts.join(format!("{BOT_CONVERSATION}.jsonl")), body).unwrap();
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some(BOT_CONVERSATION))
        .unwrap();
    let mark = || {
        server
            .service
            .store()
            .put_chat_resumes(&[ChatResume {
                chat_id: chat,
                claude_session_id: BOT_CONVERSATION.to_string(),
                model: "opus".into(),
                mode: "default".into(),
                prompt: "Continue from where you left off.".into(),
                kind: ChatResumeKind::Update,
                state: ChatResumeState::Answering,
                effort: "high".into(),
            }])
            .unwrap()
    };
    let (hub, control) = after_restart(&server);

    let moved = server.bots.join("moved-away");
    std::fs::rename(&dir, &moved).unwrap();
    for linked in [false, true] {
        if linked {
            std::os::unix::fs::symlink(&moved, &dir).unwrap();
        }
        mark();
        assert_eq!(resumed(control.resume_marked(true).await).await, [false]);
        assert_eq!(server.recorded("starts"), "", "linked: {linked}");
        assert_eq!(mark_rows(&server), 0);
    }
    std::fs::remove_file(&dir).unwrap();
    std::fs::rename(&moved, &dir).unwrap();

    mark();
    assert_eq!(resumed(control.resume_marked(true).await).await, [true]);
    wait_for("the resumed process", || {
        server.recorded("stdin").contains("Continue from")
    })
    .await;
    let starts = server.recorded("starts");
    assert!(
        starts.contains(&format!("--resume {BOT_CONVERSATION}")),
        "{starts}"
    );
    // The mark's effort and the bot's settings both go to the resumed process.
    assert!(starts.contains("--effort high"), "{starts}");
    assert!(
        starts.contains("--settings {\"autoMemoryEnabled\":false"),
        "{starts}"
    );
    // It runs in the bot's folder, not in the session's worktree.
    assert_eq!(server.recorded("cwds").trim(), cwd.display().to_string());
    let owner = serpiff_core::store::ChatOwner::Bot(bot.id);
    assert!(hub.activity(owner, chat).is_some());
    assert!(hub.activity(server.sid(), chat).is_none());
    hub.stop_all().await;
}

#[tokio::test]
async fn a_quit_mark_of_a_bot_is_offered_with_its_name() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    let (bot, chat) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    let cwd = dir.canonicalize().unwrap();
    let transcripts =
        serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    std::fs::create_dir_all(&transcripts).unwrap();
    let line = json!({"type":"user","cwd":cwd,"message":{"role":"user","content":"hello"}});
    std::fs::write(
        transcripts.join(format!("{BOT_CONVERSATION}.jsonl")),
        line.to_string() + "\n",
    )
    .unwrap();
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some(BOT_CONVERSATION))
        .unwrap();
    server
        .service
        .store()
        .put_chat_resumes(&[ChatResume {
            chat_id: chat,
            claude_session_id: BOT_CONVERSATION.to_string(),
            model: "opus".into(),
            mode: "default".into(),
            prompt: "go on".into(),
            kind: ChatResumeKind::Quit,
            state: ChatResumeState::Tasks,
            effort: "medium".into(),
        }])
        .unwrap();
    let (_hub, control) = after_restart(&server);
    let found = control.list_resumable(true).await;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].owner, serpiff_core::store::ChatOwner::Bot(bot.id));
    assert_eq!(
        (found[0].repo.as_str(), found[0].session_name.as_str()),
        ("", "Ann")
    );
    // Without the folder the mark is dropped.
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(control.list_resumable(true).await.is_empty());
    assert!(quit_rows(&server).is_empty());
}

#[tokio::test]
async fn discarding_a_bot_does_not_forget_the_session_with_the_same_number() {
    let server = serve(Some("tok")).await;
    let chat = server.chat();
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some("conv-s"))
        .unwrap();
    let (bot, bot_chat) = server.make_bot("Ann");
    assert_eq!(bot.id.0, server.sid().0);
    server
        .service
        .store()
        .set_claude_chat_session_id(bot_chat, Some("conv-b"))
        .unwrap();
    server
        .hub
        .discard_session(serpiff_core::store::ChatOwner::Bot(bot.id))
        .await;
    assert_eq!(
        server.record(chat).unwrap().claude_session_id.as_deref(),
        Some("conv-s")
    );
    assert_eq!(
        server
            .record(bot_chat)
            .unwrap()
            .claude_session_id
            .as_deref(),
        Some("conv-b")
    );
    // A session's discard forgets its own and not the bot's.
    server.hub.discard_session(server.sid()).await;
    assert_eq!(server.record(chat).unwrap().claude_session_id, None);
    assert_eq!(
        server
            .record(bot_chat)
            .unwrap()
            .claude_session_id
            .as_deref(),
        Some("conv-b")
    );
}

#[tokio::test]
async fn a_bots_location_is_its_real_folder_only() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    assert_eq!(
        server.service.bot_folder_location(bot.id).unwrap(),
        Some(dir.clone())
    );
    assert_eq!(
        server
            .service
            .bot_folder_location(serpiff_core::store::BotId(999))
            .unwrap(),
        None
    );
    let elsewhere = TempDir::new().unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(elsewhere.path(), &dir).unwrap();
    assert_eq!(server.service.bot_folder_location(bot.id).unwrap(), None);
    std::fs::remove_file(&dir).unwrap();
    std::fs::write(&dir, "a file").unwrap();
    assert_eq!(server.service.bot_folder_location(bot.id).unwrap(), None);
}

#[tokio::test]
async fn a_failed_row_removes_the_folder_this_call_made_but_not_a_taken_over_one() {
    let server = serve(Some("tok")).await;
    // Every chat row insert fails: the bot's row and chat are one transaction, so neither stays.
    server
        .service
        .store()
        .exec_raw(
            "CREATE TRIGGER no_chats BEFORE INSERT ON claude_chats \
             BEGIN SELECT RAISE(ABORT, 'no'); END;",
        )
        .unwrap();
    assert!(server.service.create_bot("Ann", "x").is_err());
    assert!(!server.bots.join("Ann").exists());
    assert!(server.service.store().list_bots().unwrap().is_empty());
    // A folder of ours that was taken over stays.
    let ours = server.bots.join("Bob");
    std::fs::create_dir_all(&ours).unwrap();
    std::fs::write(ours.join("CLAUDE.md"), serpiff_core::bot::claude_md()).unwrap();
    std::fs::write(ours.join("MEMORY.md"), "2026 a fact\n").unwrap();
    assert!(server.service.create_bot("Bob", "x").is_err());
    assert_eq!(
        std::fs::read_to_string(ours.join("MEMORY.md")).unwrap(),
        "2026 a fact\n"
    );
}

#[test]
fn bots_made_at_the_same_time_do_not_take_each_others_folders() {
    // One name from many threads: one bot, and its folder is whole.
    let dir = TempDir::new().unwrap();
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        config(dir.path(), "claude"),
    ));
    let root = dir.path().canonicalize().unwrap().join("bots");
    service.set_bots_root(root.clone());
    let threads: Vec<_> = (0..8)
        .map(|_| {
            let service = Arc::clone(&service);
            std::thread::spawn(move || service.create_bot("Same", "x").is_ok())
        })
        .collect();
    let made = threads
        .into_iter()
        .map(|t| t.join().unwrap())
        .filter(|ok| *ok)
        .count();
    assert_eq!(made, 1);
    assert!(root.join("Same/CLAUDE.md").is_file());
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
    // Names that make one folder name get their own.
    let threads: Vec<_> = ["a b", "a-b", "a  b", "a!b"]
        .into_iter()
        .map(|name| {
            let service = Arc::clone(&service);
            std::thread::spawn(move || service.create_bot(name, "x").unwrap().bot.folder)
        })
        .collect();
    let mut folders: Vec<String> = threads.into_iter().map(|t| t.join().unwrap()).collect();
    folders.sort();
    folders.dedup();
    assert_eq!(folders.len(), 4, "{folders:?}");
}

#[tokio::test]
async fn a_bots_chat_keeps_its_conversation_while_the_folder_is_gone() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some(BOT_CONVERSATION))
        .unwrap();
    std::fs::remove_dir_all(server.bot_dir(&bot)).unwrap();
    let mut ws = server.connect_bot(bot.id.0).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(
        events.iter().any(|e| e["type"] == "history_unavailable"),
        "{events:?}"
    );
    assert_eq!(
        server.record(chat).unwrap().claude_session_id.as_deref(),
        Some(BOT_CONVERSATION)
    );
    // No commands, and no `claude` is started for them.
    send(&mut ws, json!({"type":"list_commands"})).await;
    let events = read_until(&mut ws, is("commands")).await;
    assert!(events.last().unwrap()["commands"].is_null());
    assert_eq!(server.recorded("argv"), "");
}

impl Server {
    /// Keeps `dir` until the server is dropped.
    fn keep(&self, dir: TempDir) {
        self._dirs.lock().unwrap().push(dir);
    }

    /// Makes the bots' root a link to the real one (as `~/serpiff` is on a real machine) and
    /// returns the link.
    fn link_the_bots_root(&self) -> PathBuf {
        let parent = TempDir::new().unwrap();
        let link = parent.path().canonicalize().unwrap().join("via-link");
        std::os::unix::fs::symlink(&self.bots, &link).unwrap();
        self.service.set_bots_root(link.clone());
        self.keep(parent);
        link
    }
}

#[tokio::test]
async fn the_history_shows_again_when_a_missing_folder_comes_back() {
    let server = serve(Some("tok")).await;
    // The root is behind a link: the transcript directory is named by the real path, which a
    // folder that is gone cannot be resolved to by itself.
    server.link_the_bots_root();
    let (bot, chat) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    server.write_chain_in(&dir, BOT_CONVERSATION, CHAIN);
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some(BOT_CONVERSATION))
        .unwrap();
    let moved = server.bots.join("elsewhere");
    std::fs::rename(&dir, &moved).unwrap();
    let mut ws = server.connect_bot(bot.id.0).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(events.iter().any(|e| e["type"] == "history"), "{events:?}");
    drop(ws);
    server
        .hub
        .stop_session(serpiff_core::store::ChatOwner::Bot(bot.id))
        .await;
    server
        .hub
        .allow_session(serpiff_core::store::ChatOwner::Bot(bot.id));
    std::fs::rename(&moved, &dir).unwrap();
    let mut ws = server.connect_bot(bot.id.0).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(events.iter().any(|e| e["type"] == "history"), "{events:?}");
}

#[tokio::test]
async fn the_cwd_does_not_change_while_the_disk_behind_the_root_link_is_away() {
    let server = serve(Some("tok")).await;
    let link = server.link_the_bots_root();
    let (bot, _) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    // The disk goes away: the link points at nothing for a while.
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(server.bots.join("not-mounted"), &link).unwrap();
    assert_eq!(
        server.service.bot_cwd(&bot.folder),
        dir,
        "the first real path is kept"
    );
    // The connection goes on: it is not closed as a deleted bot, and the start works.
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    assert_eq!(server.argv()[0], format!("cwd={}", dir.display()));
    let pid = server.pid();
    // A new connection finds the running conversation, which is not discarded.
    let mut again = server.connect_bot(bot.id.0).await;
    let events = read_until(&mut again, is("replayed")).await;
    assert_eq!(events.last().unwrap()["running"], true, "{events:?}");
    assert!(process_alive(pid));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_chat_attached_before_the_root_could_be_resolved_keeps_its_conversation() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some(BOT_CONVERSATION))
        .unwrap();
    // The root is a link to a disk that is not there yet.
    let parent = TempDir::new().unwrap();
    let link = parent.path().canonicalize().unwrap().join("via-link");
    let later = parent.path().canonicalize().unwrap().join("later");
    std::os::unix::fs::symlink(&later, &link).unwrap();
    server.service.set_bots_root(link);
    let mut ws = server.connect_bot(bot.id.0).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(events.iter().any(|e| e["type"] == "history_unavailable"));
    drop(ws);
    // The disk comes: the same bots are there, and the chat is made again at the real path.
    std::fs::rename(&server.bots, &later).unwrap();
    let real = later.join(&bot.folder);
    server.write_chain_in(&real, BOT_CONVERSATION, CHAIN);
    let mut ws = server.connect_bot(bot.id.0).await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert!(events.iter().any(|e| e["type"] == "history"), "{events:?}");
    assert_eq!(
        server.record(chat).unwrap().claude_session_id.as_deref(),
        Some(BOT_CONVERSATION)
    );
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    assert_eq!(server.argv()[0], format!("cwd={}", real.display()));
    server.hub.stop_all().await;
    std::fs::rename(&later, &server.bots).unwrap();
}

#[tokio::test]
async fn another_folders_conversation_empties_the_row_unless_the_folder_is_gone() {
    let server = serve(Some("tok")).await;
    let mut chats = Vec::new();
    for name in ["Real", "Linked"] {
        let (bot, chat) = server.make_bot(name);
        let dir = server.bot_dir(&bot);
        // A transcript in this folder's directory that says another cwd.
        let projects =
            serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &dir);
        std::fs::create_dir_all(&projects).unwrap();
        let line =
            json!({"type":"user","cwd":"/somewhere/else","message":{"role":"user","content":"hi"}});
        std::fs::write(
            projects.join(format!("{BOT_CONVERSATION}.jsonl")),
            line.to_string() + "\n",
        )
        .unwrap();
        server
            .service
            .store()
            .set_claude_chat_session_id(chat, Some(BOT_CONVERSATION))
            .unwrap();
        if name == "Linked" {
            let target = TempDir::new().unwrap();
            std::fs::remove_dir_all(&dir).unwrap();
            std::os::unix::fs::symlink(target.path(), &dir).unwrap();
            server.keep(target);
        }
        let mut ws = server.connect_bot(bot.id.0).await;
        read_until(&mut ws, is("replayed")).await;
        chats.push(chat);
    }
    // The folder is there: it is another folder's conversation, and the row is emptied.
    assert_eq!(server.record(chats[0]).unwrap().claude_session_id, None);
    // The folder is a link: that is no reason to forget the conversation.
    assert_eq!(
        server
            .record(chats[1])
            .unwrap()
            .claude_session_id
            .as_deref(),
        Some(BOT_CONVERSATION)
    );
}

#[test]
fn a_delete_and_a_make_of_the_same_name_leave_a_whole_bot_or_none() {
    let dir = TempDir::new().unwrap();
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        config(dir.path(), "claude"),
    ));
    let root = dir.path().canonicalize().unwrap().join("bots");
    service.set_bots_root(root.clone());
    for _ in 0..30 {
        let old = service.create_bot("Ann", "x").unwrap().bot;
        let (a, b) = (Arc::clone(&service), Arc::clone(&service));
        let delete = std::thread::spawn(move || a.delete_bot(old.id, true).unwrap());
        let make = std::thread::spawn(move || b.create_bot("Ann", "x").is_ok());
        delete.join().unwrap();
        make.join().unwrap();
        // Whatever the order, a row has its folder, and a folder of ours has its row.
        for bot in service.store().list_bots().unwrap() {
            assert!(
                root.join(&bot.folder).join("CLAUDE.md").is_file(),
                "{bot:?}"
            );
        }
        for entry in std::fs::read_dir(&root).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(service.store().bot_folder_in_use(&name).unwrap(), "{name}");
        }
        for bot in service.store().list_bots().unwrap() {
            service.delete_bot(bot.id, true).unwrap();
        }
    }
}

#[tokio::test]
async fn a_deletion_finishes_when_the_client_goes_away_while_the_process_is_being_stopped() {
    use tokio::io::AsyncWriteExt;
    let server = serve_with(Some("tok"), STUBBORN_CLAUDE, Duration::from_secs(2)).await;
    let (bot, _) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid = server.pid();
    let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", server.port))
        .await
        .unwrap();
    let request = format!(
        "DELETE /api/bots/{}?remove_folder=1 HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\
         x-serpiff-token: tok\r\nOrigin: http://127.0.0.1:{}\r\n\
         Connection: close\r\n\r\n",
        bot.id.0, server.port, server.port
    );
    tcp.write_all(request.as_bytes()).await.unwrap();
    // The stop is waiting out the grace period (the process does not go by itself): the client
    // goes away now, before the row is touched.
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(process_alive(pid));
    assert!(server.service.store().get_bot(bot.id).unwrap().is_some());
    drop(tcp);
    let service = Arc::clone(&server.service);
    let id = bot.id;
    wait_for("the bot to be deleted", move || {
        service.store().get_bot(id).unwrap().is_none()
    })
    .await;
    wait_for("the folder to be removed", || !dir.exists()).await;
    wait_until_dead(pid).await;
}

#[tokio::test]
async fn a_start_on_a_chat_attached_before_the_root_resolved_is_told_to_reconnect() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let parent = TempDir::new().unwrap();
    let link = parent.path().canonicalize().unwrap().join("via-link");
    let later = parent.path().canonicalize().unwrap().join("later");
    std::os::unix::fs::symlink(&later, &link).unwrap();
    server.service.set_bots_root(link);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    // The disk comes, and the root resolves: this connection's path is not the real one.
    std::fs::rename(&server.bots, &later).unwrap();
    start(&mut ws).await;
    // The start's first message is not lost: it is refused with an error first (the web puts the text back), then the connection is told to come again.
    let seen = read_until(&mut ws, is("error")).await;
    assert_eq!(
        seen.last().unwrap()["code"],
        "worktree_unreadable",
        "{seen:?}"
    );
    let frame = next_close(&mut ws).await;
    assert_eq!(u16::from(frame.code), 1013, "{frame:?}");
    assert_eq!(server.recorded("argv"), "");
    // Again, it is at the real path and the start works.
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    assert_eq!(
        server.argv()[0],
        format!("cwd={}", later.join(&bot.folder).display())
    );
    // A command list is told the same on a connection of the old path.
    server.hub.stop_all().await;
    server.keep(parent);
    std::fs::rename(&later, &server.bots).unwrap();
}

#[tokio::test]
async fn a_start_that_is_refused_leaves_the_running_conversation_alone() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid = server.pid();
    let moved = server.bots.join("away");
    std::fs::rename(&dir, &moved).unwrap();
    start(&mut ws).await;
    let events = read_until(&mut ws, is("error")).await;
    assert_eq!(events.last().unwrap()["code"], "bot_folder_missing");
    assert!(
        events
            .iter()
            .all(|e| e["type"] != "started" && e["type"] != "exited"),
        "{events:?}"
    );
    assert!(process_alive(pid));
    // The conversation still answers.
    send(&mut ws, json!({"type":"send","text":"still here"})).await;
    read_until(&mut ws, is("result")).await;
    std::fs::rename(&moved, &dir).unwrap();
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_rewind_without_a_process_starts_one_with_the_settings_in_a_prepared_folder() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain_in(&dir, "fake-session", CHAIN);
    end_keeping_the_conversation(&server, &mut ws).await;
    std::fs::write(dir.join("CLAUDE.md"), "stale").unwrap();
    send(&mut ws, rewind("u-two", false, true)).await;
    read_until(&mut ws, is("rewound")).await;
    let argv = server.argv();
    let at = argv
        .iter()
        .position(|a| a == "--settings")
        .expect("--settings");
    assert_eq!(argv[at + 1], serpiff_core::bot::BOT_SETTINGS);
    assert_eq!(
        std::fs::read_to_string(dir.join("CLAUDE.md")).unwrap(),
        serpiff_core::bot::claude_md()
    );
    wait_until_dead(server.pid()).await;
    wait_for("the rewind process to be reaped", || {
        server.hub.own_pids().is_empty()
    })
    .await;

    // Without the folder nothing is started, and nothing is made.
    std::fs::remove_file(server.scripts.path().join("argv")).unwrap();
    let moved = server.bots.join("away");
    std::fs::rename(&dir, &moved).unwrap();
    send(&mut ws, rewind("u-two", false, true)).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "bot_folder_missing");
    assert_eq!(server.recorded("argv"), "");
    assert!(!dir.exists());
    std::fs::rename(&moved, &dir).unwrap();
}

#[tokio::test]
async fn the_list_shows_a_busy_bot_and_a_delete_closes_its_socket_for_good() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    let (bot, chat) = server.make_bot("Ann");
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    let owner = serpiff_core::store::ChatOwner::Bot(bot.id);
    let hub = Arc::clone(&server.hub);
    wait_for("busy", move || {
        hub.activity(owner, chat) == Some(ChatActivity::Busy)
    })
    .await;
    let (code, list) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(code, 200);
    assert_eq!(list[0]["claude"], "busy", "{list}");

    let (code, _) = server
        .api("DELETE", &format!("/api/bots/{}", bot.id.0), None, true)
        .await;
    assert_eq!(code, 200);
    // Closed as a closed chat (1011), which the web does not reconnect to.
    let frame = next_close(&mut ws).await;
    assert_eq!(u16::from(frame.code), 1011);
}

#[tokio::test]
async fn a_dotted_folder_is_shown_not_launched() {
    let server = serve(Some("tok")).await;
    let opener = write_script(
        server.scripts.path(),
        "opener",
        "printf '%s\\n' \"$@\" > '@D@/opened'",
    );
    server
        .service
        .set_folder_opener(opener.display().to_string());
    let (bot, _) = server.make_bot("v1.2 notes");
    assert!(bot.folder.contains('.'));
    let (code, _) = server
        .api(
            "POST",
            &format!("/api/bots/{}/open-folder", bot.id.0),
            None,
            true,
        )
        .await;
    assert_eq!(code, 204);
    let opened = server.recorded("opened");
    let args: Vec<&str> = opened.lines().collect();
    assert_eq!(args, ["-R", &server.bot_dir(&bot).display().to_string()]);
}

#[tokio::test]
async fn bot_errors_have_their_own_codes() {
    let server = serve(Some("tok")).await;
    let (code, body) = server
        .api(
            "POST",
            "/api/bots",
            Some(json!({"name": "", "purpose": "x"})),
            true,
        )
        .await;
    assert_eq!((code, body["code"].clone()), (400, json!("invalid_bot")));
    for (method, uri, body) in [
        ("PATCH", "/api/bots/999", Some(json!({"name": "x"}))),
        ("DELETE", "/api/bots/999", None),
        ("POST", "/api/bots/999/open-folder", None),
        ("GET", "/api/bots/999/claude/sessions", None),
    ] {
        let (code, body) = server.api(method, uri, body, true).await;
        assert_eq!(
            (code, body["code"].clone()),
            (404, json!("no_such_bot")),
            "{uri}"
        );
    }
}

// == Bot avatars (docs/design.md §88, Issue #1418) ============================

/// A PNG as far as the server looks: the signature and a few bytes.
fn png(extra: usize) -> Vec<u8> {
    let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    bytes.extend(std::iter::repeat_n(7u8, extra));
    bytes
}

impl Server {
    /// `method uri` with raw bytes (and the token as a header when `token`): the status, the
    /// headers and the body.
    async fn raw(
        &self,
        method: &str,
        uri: &str,
        headers: &[(&str, &str)],
        body: Vec<u8>,
        token: bool,
    ) -> (u16, axum::http::HeaderMap, Vec<u8>) {
        let mut request = Request::builder().method(method).uri(uri);
        if token {
            request = request.header("x-serpiff-token", "tok");
        }
        for (k, v) in headers {
            request = request.header(*k, *v);
        }
        let response = self
            .router
            .clone()
            .oneshot(request.body(Body::from(body)).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, headers, bytes.to_vec())
    }
}

#[tokio::test]
async fn a_bots_picture_is_patched_by_key_and_null_goes_back_to_the_default() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let uri = format!("/api/bots/{}", bot.id.0);
    let patch = |body: Value| {
        let (server, uri) = (&server, uri.clone());
        async move { server.api("PATCH", &uri, Some(body), true).await }
    };
    // A new bot has the defaults.
    let (_, list) = server.api("GET", "/api/bots", None, true).await;
    assert!(list[0]["icon"].is_null() && list[0]["color"].is_null() && list[0]["avatar"].is_null());

    let (code, body) = patch(json!({"icon": "cat"})).await;
    assert_eq!(
        (code, &body["icon"], &body["color"], &body["name"]),
        (200, &json!("cat"), &Value::Null, &json!("Ann")),
        "{body}"
    );
    let (code, body) = patch(json!({"color": "teal", "name": "Bea"})).await;
    assert_eq!(
        (code, &body["icon"], &body["color"], &body["name"]),
        (200, &json!("cat"), &json!("teal"), &json!("Bea")),
        "{body}"
    );
    // `null` is the default again; the key that is not there is left alone.
    let (code, body) = patch(json!({"icon": null})).await;
    assert_eq!(
        (code, &body["icon"], &body["color"]),
        (200, &Value::Null, &json!("teal")),
        "{body}"
    );
    let (code, body) = patch(json!({"icon": "robot", "color": null})).await;
    assert_eq!(
        (code, &body["icon"], &body["color"]),
        (200, &json!("robot"), &Value::Null),
        "{body}"
    );
    // Not a preset, none of the keys, or a key that is not known.
    for bad in [
        json!({"icon": "dragon"}),
        json!({"color": "magenta"}),
        json!({}),
        json!({"name": "   "}),
        json!({"name": null}),
    ] {
        let (code, body) = patch(bad.clone()).await;
        assert_eq!((code, &body["code"]), (400, &json!("invalid_bot")), "{bad}");
    }
    let (code, _) = patch(json!({"size": 3})).await;
    assert_eq!(code, 400);
    // A refused change changes nothing.
    let stored = server.service.store().get_bot(bot.id).unwrap().unwrap();
    assert_eq!(
        (stored.name.as_str(), stored.icon.as_deref(), stored.color),
        ("Bea", Some("robot"), None)
    );
    let (code, body) = server
        .api("PATCH", "/api/bots/999", Some(json!({"icon": "cat"})), true)
        .await;
    assert_eq!((code, &body["code"]), (404, &json!("no_such_bot")));
}

#[tokio::test]
async fn a_bot_is_made_with_a_picture_and_an_unknown_one_in_the_database_reads_as_the_default() {
    let server = serve(Some("tok")).await;
    let (code, body) = server
        .api(
            "POST",
            "/api/bots",
            Some(json!({"name": "Ann", "purpose": "x", "icon": "clock", "color": "red"})),
            true,
        )
        .await;
    assert_eq!(
        (code, &body["icon"], &body["color"]),
        (200, &json!("clock"), &json!("red")),
        "{body}"
    );
    let id = body["id"].as_i64().unwrap();
    for (name, only) in [
        ("Solo icon", json!({"icon": "cat"})),
        ("Solo color", json!({"color": "pink"})),
    ] {
        let mut request = json!({"name": name, "purpose": "x"});
        request
            .as_object_mut()
            .unwrap()
            .extend(only.as_object().unwrap().clone());
        let (code, body) = server.api("POST", "/api/bots", Some(request), true).await;
        assert_eq!(code, 200, "{body}");
        assert_eq!(
            body["icon"],
            only.get("icon").cloned().unwrap_or(Value::Null)
        );
        assert_eq!(
            body["color"],
            only.get("color").cloned().unwrap_or(Value::Null)
        );
    }
    for bad in [json!({"icon": "dragon"}), json!({"color": "magenta"})] {
        let mut request = json!({"name": "Bea", "purpose": "x"});
        request
            .as_object_mut()
            .unwrap()
            .extend(bad.as_object().unwrap().clone());
        let (code, body) = server.api("POST", "/api/bots", Some(request), true).await;
        assert_eq!((code, &body["code"]), (400, &json!("invalid_bot")));
    }
    let (_, list) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(
        list.as_array().unwrap().len(),
        3,
        "a refused one is not made"
    );

    // A value a later build wrote: shown as the default, kept in the row.
    server
        .service
        .store()
        .update_bot(BotId(id), None, Some(Some("dragon")), Some(Some("magenta")))
        .unwrap();
    let (_, list) = server.api("GET", "/api/bots", None, true).await;
    assert!(
        list[0]["icon"].is_null() && list[0]["color"].is_null(),
        "{list}"
    );
    let stored = server.service.store().get_bot(BotId(id)).unwrap().unwrap();
    assert_eq!(stored.icon.as_deref(), Some("dragon"));
}

#[tokio::test]
async fn a_bots_own_image_is_put_read_and_taken_away() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let uri = format!("/api/bots/{}/avatar", bot.id.0);
    let (code, _, body) = server.raw("GET", &uri, &[], vec![], true).await;
    assert_eq!(code, 404);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["code"],
        "no_avatar"
    );
    // Taking away what is not there is fine.
    let (code, _, _) = server.raw("DELETE", &uri, &[], vec![], true).await;
    assert_eq!(code, 204);

    let image = png(100);
    let (code, _, body) = server
        .raw(
            "PUT",
            &uri,
            &[("content-type", "image/png")],
            image.clone(),
            true,
        )
        .await;
    assert_eq!(code, 200, "{}", String::from_utf8_lossy(&body));
    let row: Value = serde_json::from_slice(&body).unwrap();
    assert!(row["avatar"].is_string() && row["id"] == bot.id.0, "{row}");
    assert_eq!(
        std::fs::read(server.service.bot_avatar_path(bot.id)).unwrap(),
        image
    );
    let (_, list) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(list[0]["avatar"], row["avatar"]);

    // The same headers as a blob has; `?token=` is enough (an `<img>` cannot send the header).
    let (code, headers, body) = server
        .raw("GET", &format!("{uri}?token=tok&v=1"), &[], vec![], false)
        .await;
    assert_eq!((code, &body), (200, &image));
    let header = |name: &str| headers.get(name).unwrap().to_str().unwrap().to_string();
    assert_eq!(header("content-type"), "image/png");
    assert_eq!(header("x-content-type-options"), "nosniff");
    assert!(header("content-security-policy").starts_with("sandbox"));
    assert_eq!(header("cache-control"), "no-cache");
    let etag = header("etag");
    let (code, headers, body) = server
        .raw("GET", &uri, &[("if-none-match", &etag)], vec![], true)
        .await;
    assert_eq!((code, body.len()), (304, 0));
    assert_eq!(headers.get("etag").unwrap().to_str().unwrap(), etag);
    // Another image has another ETag.
    let (code, _, _) = server.raw("PUT", &uri, &[], png(5), true).await;
    assert_eq!(code, 200);
    let (code, _, body) = server
        .raw("GET", &uri, &[("if-none-match", &etag)], vec![], true)
        .await;
    assert_eq!((code, body), (200, png(5)));

    let (code, _, _) = server.raw("DELETE", &uri, &[], vec![], true).await;
    assert_eq!(code, 204);
    assert!(!server.service.bot_avatar_path(bot.id).exists());
    let (code, _, _) = server.raw("GET", &uri, &[], vec![], true).await;
    assert_eq!(code, 404);
    let (_, list) = server.api("GET", "/api/bots", None, true).await;
    assert!(list[0]["avatar"].is_null());
}

#[tokio::test]
async fn a_bots_own_image_must_be_a_small_png() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let uri = format!("/api/bots/{}/avatar", bot.id.0);
    let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0];
    jpeg.extend([0u8; 20]);
    let too_big = png(256 * 1024 - 7);
    let way_too_big = png(3 * 1024 * 1024);
    for body in [jpeg, vec![], png(0)[..7].to_vec(), too_big, way_too_big] {
        let len = body.len();
        let (code, _, answer) = server.raw("PUT", &uri, &[], body, true).await;
        assert_eq!(code, 400, "{len} bytes");
        assert_eq!(
            serde_json::from_slice::<Value>(&answer).unwrap()["code"],
            "invalid_avatar",
            "{len} bytes"
        );
    }
    assert!(!server.service.bot_avatar_path(bot.id).exists());
    // The limit itself is fine.
    let (code, _, _) = server
        .raw("PUT", &uri, &[], png(256 * 1024 - 8), true)
        .await;
    assert_eq!(code, 200);
}

#[tokio::test]
async fn the_avatar_routes_need_the_token_and_a_bot() {
    let server = serve(None).await;
    let (bot, _) = server.make_bot("Ann");
    for method in ["GET", "PUT", "DELETE"] {
        let uri = format!("/api/bots/{}/avatar", bot.id.0);
        let (code, _, body) = server.raw(method, &uri, &[], png(1), false).await;
        assert_eq!(code, 403, "{method}");
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["code"],
            "token_required"
        );
    }
    let server = serve(Some("tok")).await;
    for method in ["GET", "PUT", "DELETE"] {
        let (code, _, body) = server
            .raw(method, "/api/bots/999/avatar", &[], png(1), true)
            .await;
        assert_eq!(code, 404, "{method}");
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["code"],
            "no_such_bot"
        );
    }
    // Without the right token the middleware answers first.
    let (code, _, _) = server
        .raw("GET", "/api/bots/1/avatar?token=wrong", &[], vec![], false)
        .await;
    assert_eq!(code, 401);
}

#[tokio::test]
async fn deleting_a_bot_removes_its_own_image() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let (code, _, _) = server
        .raw(
            "PUT",
            &format!("/api/bots/{}/avatar", bot.id.0),
            &[],
            png(3),
            true,
        )
        .await;
    assert_eq!(code, 200);
    let path = server.service.bot_avatar_path(bot.id);
    assert!(path.exists());
    let leftover = path.with_extension("png.tmp");
    std::fs::write(&leftover, b"half").unwrap();
    let (code, body) = server
        .api("DELETE", &format!("/api/bots/{}", bot.id.0), None, true)
        .await;
    assert_eq!((code, &body["notes"]), (200, &json!([])), "{body}");
    assert!(!path.exists() && !leftover.exists());
}

// == Scheduled runs of bots (docs/design.md §77, Issue #1348) =================

use serpiff_core::schedule::{ScheduleKind, Timing};
use serpiff_core::store::{ChatOwner, NewSchedule, RunOutcome};
use serpiff_server::bot_scheduler::Scheduler;

impl Server {
    /// Makes a daily schedule through the API; its id.
    async fn make_schedule(&self, bot: i64, prompt: &str) -> i64 {
        let (code, body) = self
            .api(
                "POST",
                &format!("/api/bots/{bot}/schedules"),
                Some(json!({"kind":"daily","minute":0,"hour":9,"prompt":prompt})),
                true,
            )
            .await;
        assert_eq!(code, 200, "{body}");
        body["id"].as_i64().unwrap()
    }

    /// Runs schedule `sid` now through the API.
    async fn run_now(&self, bot: i64, sid: i64) -> (u16, Value) {
        self.api(
            "POST",
            &format!("/api/bots/{bot}/schedules/{sid}/run"),
            None,
            true,
        )
        .await
    }

    fn bot_chat_id(&self, bot: i64) -> ChatId {
        self.service
            .store()
            .default_bot_claude_chat(serpiff_core::store::BotId(bot))
            .unwrap()
            .id
    }

    /// Waits until the schedule has an ended run and the bot's chat is free again.
    async fn wait_run_over(&self, bot: i64, sid: i64) {
        let chat = self.bot_chat_id(bot);
        let store = self.service.store();
        let owner = ChatOwner::Bot(serpiff_core::store::BotId(bot));
        wait_for("the run to be over", || {
            store.last_ended_schedule_run(sid).unwrap().is_some()
                && self.hub.running_schedule(owner, chat).is_none()
        })
        .await;
    }

    async fn schedule_list(&self, bot: i64) -> Value {
        let (code, body) = self
            .api("GET", &format!("/api/bots/{bot}/schedules"), None, true)
            .await;
        assert_eq!(code, 200, "{body}");
        body
    }

    async fn bot_claude(&self, bot: i64) -> Value {
        let (_, body) = self.api("GET", "/api/bots", None, true).await;
        body.as_array()
            .unwrap()
            .iter()
            .find(|b| b["id"] == bot)
            .unwrap()["claude"]
            .clone()
    }
}

fn is_scheduled(phase: &'static str) -> impl Fn(&Value) -> bool {
    move |e| e["type"] == "scheduled_run" && e["phase"] == phase
}

#[tokio::test]
async fn the_schedule_routes_need_the_startup_token_and_a_bot() {
    let server = serve(None).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    for (method, uri) in [
        ("GET", format!("/api/bots/{id}/schedules")),
        ("POST", format!("/api/bots/{id}/schedules")),
        ("PATCH", format!("/api/bots/{id}/schedules/1")),
        ("DELETE", format!("/api/bots/{id}/schedules/1")),
        ("POST", format!("/api/bots/{id}/schedules/1/run")),
        ("GET", format!("/api/bots/{id}/schedules/1/runs")),
        ("POST", format!("/api/bots/{id}/schedules/seen")),
    ] {
        let (code, body) = server
            .api(
                method,
                &uri,
                Some(json!({"kind":"hourly","minute":5,"prompt":"p"})),
                false,
            )
            .await;
        assert_eq!(
            (code, &body["code"]),
            (403, &json!("token_required")),
            "{method} {uri}"
        );
    }
    let server = serve(Some("tok")).await;
    for (method, uri) in [
        ("GET", "/api/bots/999/schedules"),
        ("POST", "/api/bots/999/schedules/seen"),
        ("POST", "/api/bots/999/schedules/1/run"),
        ("GET", "/api/bots/999/schedules/1/runs"),
        ("DELETE", "/api/bots/999/schedules/1"),
    ] {
        let (code, body) = server.api(method, uri, None, true).await;
        assert_eq!((code, &body["code"]), (404, &json!("no_such_bot")), "{uri}");
    }
    let (code, body) = server
        .api(
            "POST",
            "/api/bots/999/schedules",
            Some(json!({"kind":"hourly","minute":5,"prompt":"p"})),
            true,
        )
        .await;
    assert_eq!((code, &body["code"]), (404, &json!("no_such_bot")));
}

#[tokio::test]
async fn schedules_are_made_listed_changed_and_deleted() {
    let server = serve(Some("tok")).await;
    let (ann, _) = server.make_bot("Ann");
    let (bob, _) = server.make_bot("Bob");
    let base = format!("/api/bots/{}/schedules", ann.id.0);

    let (code, made) = server
        .api(
            "POST",
            &base,
            Some(json!({"kind":"weekly","minute":30,"hour":8,"weekday":1,"prompt":" Look.\r\n\r\nAt the PRs. "})),
            true,
        )
        .await;
    assert_eq!(code, 200, "{made}");
    assert_eq!(made["kind"], "weekly");
    assert_eq!(made["prompt"], "Look.\nAt the PRs.");
    assert_eq!(made["enabled"], true);
    assert_eq!(made["consecutive_failures"], 0);
    assert_eq!(made["running"], false);
    assert_eq!(made["last_run"], Value::Null);
    let next = made["next_due"].as_str().unwrap();
    assert_eq!(next.len(), 16, "{next}");
    assert!(next.ends_with("08:30"), "{next}");
    let sid = made["id"].as_i64().unwrap();

    // The fields of another kind, and anything out of range, are refused.
    for bad in [
        json!({"kind":"monthly","minute":1,"prompt":"p"}),
        json!({"kind":"hourly","minute":60,"prompt":"p"}),
        json!({"kind":"hourly","minute":5,"hour":1,"prompt":"p"}),
        json!({"kind":"daily","minute":5,"prompt":"p"}),
        json!({"kind":"weekly","minute":5,"hour":3,"weekday":7,"prompt":"p"}),
        json!({"kind":"once","once_at":"2000-01-01T00:00","prompt":"p"}),
        json!({"kind":"once","once_at":"2999-01-01T00:00","prompt":"p"}),
        json!({"kind":"once","once_at":"tomorrow","prompt":"p"}),
        json!({"kind":"hourly","minute":5,"prompt":"   "}),
        json!({"kind":"hourly","minute":5,"prompt":"x".repeat(1001)}),
        json!({"kind":"hourly","minute":5,"prompt":"a\u{7}b"}),
    ] {
        let (code, body) = server.api("POST", &base, Some(bad.clone()), true).await;
        assert_eq!(
            (code, &body["code"]),
            (400, &json!("invalid_schedule")),
            "{bad}"
        );
    }
    // An unknown field is a plain 400 of the JSON.
    let (code, _) = server
        .api(
            "POST",
            &base,
            Some(json!({"kind":"hourly","minute":5,"prompt":"p","x":1})),
            true,
        )
        .await;
    assert_eq!(code, 400);

    // A `once` one far enough ahead, soon enough, takes its minute from `once_at`.
    let soon = jiff::Zoned::now()
        .checked_add(jiff::SignedDuration::from_hours(48))
        .unwrap()
        .strftime("%Y-%m-%dT%H:%M")
        .to_string();
    let (code, once) = server
        .api(
            "POST",
            &base,
            Some(json!({"kind":"once","once_at":soon,"prompt":"Once.","enabled":false})),
            true,
        )
        .await;
    assert_eq!(code, 200, "{once}");
    assert_eq!(once["once_at"], json!(soon));
    assert_eq!(once["enabled"], false);
    assert_eq!(once["next_due"], Value::Null);

    // Edits: the timing fields not sent stay, and what applies to the new kind is kept.
    let (code, patched) = server
        .api(
            "PATCH",
            &format!("{base}/{sid}"),
            Some(json!({"minute":45})),
            true,
        )
        .await;
    assert_eq!(code, 200, "{patched}");
    assert_eq!(
        (
            patched["minute"].as_i64(),
            patched["hour"].as_i64(),
            patched["weekday"].as_i64()
        ),
        (Some(45), Some(8), Some(1))
    );
    let (code, patched) = server
        .api(
            "PATCH",
            &format!("{base}/{sid}"),
            Some(json!({"kind":"hourly","minute":10})),
            true,
        )
        .await;
    assert_eq!(code, 200, "{patched}");
    assert_eq!(
        (
            patched["kind"].clone(),
            patched["hour"].clone(),
            patched["weekday"].clone()
        ),
        (json!("hourly"), Value::Null, Value::Null)
    );
    let (code, body) = server
        .api(
            "PATCH",
            &format!("{base}/{sid}"),
            Some(json!({"kind":"daily"})),
            true,
        )
        .await;
    assert_eq!(
        (code, &body["code"]),
        (400, &json!("invalid_schedule")),
        "needs an hour"
    );
    let (code, patched) = server
        .api(
            "PATCH",
            &format!("{base}/{sid}"),
            Some(json!({"prompt":"New prompt","enabled":false})),
            true,
        )
        .await;
    assert_eq!(code, 200);
    assert_eq!(
        (
            patched["prompt"].clone(),
            patched["enabled"].clone(),
            patched["next_due"].clone()
        ),
        (json!("New prompt"), json!(false), Value::Null)
    );

    // A change of timing, and turning it on, make what passed meanwhile not run.
    let store = server.service.store();
    let before = store
        .get_schedule(ann.id, sid)
        .unwrap()
        .unwrap()
        .handled_until;
    tokio::time::sleep(Duration::from_millis(5)).await;
    let (code, _) = server
        .api(
            "PATCH",
            &format!("{base}/{sid}"),
            Some(json!({"enabled":true})),
            true,
        )
        .await;
    assert_eq!(code, 200);
    let after = store
        .get_schedule(ann.id, sid)
        .unwrap()
        .unwrap()
        .handled_until;
    assert!(after > before, "{before} {after}");
    let kept = after.clone();
    tokio::time::sleep(Duration::from_millis(5)).await;
    server
        .api(
            "PATCH",
            &format!("{base}/{sid}"),
            Some(json!({"prompt":"again","enabled":true})),
            true,
        )
        .await;
    assert_eq!(
        store
            .get_schedule(ann.id, sid)
            .unwrap()
            .unwrap()
            .handled_until,
        kept
    );

    let list = server.schedule_list(ann.id.0).await;
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert_eq!(list[0]["id"], sid);
    assert_eq!(server.schedule_list(bob.id.0).await, json!([]));

    // Another bot's schedule is not found through this one.
    for (method, uri) in [
        ("PATCH", format!("/api/bots/{}/schedules/{sid}", bob.id.0)),
        ("DELETE", format!("/api/bots/{}/schedules/{sid}", bob.id.0)),
        (
            "POST",
            format!("/api/bots/{}/schedules/{sid}/run", bob.id.0),
        ),
        (
            "GET",
            format!("/api/bots/{}/schedules/{sid}/runs", bob.id.0),
        ),
    ] {
        let (code, body) = server.api(method, &uri, Some(json!({})), true).await;
        assert_eq!(
            (code, &body["code"]),
            (404, &json!("no_such_schedule")),
            "{uri}"
        );
    }
    let (code, body) = server
        .api("PATCH", &format!("{base}/999"), Some(json!({})), true)
        .await;
    assert_eq!((code, &body["code"]), (404, &json!("no_such_schedule")));

    let (code, _) = server
        .api("DELETE", &format!("{base}/{sid}"), None, true)
        .await;
    assert_eq!(code, 204);
    let (code, _) = server
        .api("DELETE", &format!("{base}/{sid}"), None, true)
        .await;
    assert_eq!(code, 404);

    // The bot list says how many, and whether there is an alert.
    let (_, bots) = server.api("GET", "/api/bots", None, true).await;
    let row = |name: &str| {
        bots.as_array()
            .unwrap()
            .iter()
            .find(|b| b["name"] == name)
            .unwrap()
            .clone()
    };
    assert_eq!(
        (
            row("Ann")["schedules"].clone(),
            row("Ann")["schedule_alert"].clone()
        ),
        (json!(1), json!(false))
    );
    assert_eq!(row("Bob")["schedules"], 0);
    assert_eq!(row("Ann")["folder"], "Ann");

    // Ten at most.
    for i in 0..9 {
        server.make_schedule(ann.id.0, &format!("n{i}")).await;
    }
    let (code, body) = server
        .api(
            "POST",
            &base,
            Some(json!({"kind":"hourly","minute":5,"prompt":"p"})),
            true,
        )
        .await;
    assert_eq!(
        (code, &body["code"]),
        (409, &json!("too_many_schedules")),
        "{body}"
    );
    // A schedule goes with its bot.
    let (code, _) = server
        .api("DELETE", &format!("/api/bots/{}", ann.id.0), None, true)
        .await;
    assert_eq!(code, 200);
    assert!(store.list_schedules(ann.id).unwrap().is_empty());
}

#[tokio::test]
async fn a_run_now_continues_the_chat_in_an_unattended_process_and_tells_the_web() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    let bot_id = bot.id.0;
    let sid = server
        .make_schedule(bot_id, "Check the pull requests.")
        .await;
    let handled_before = server
        .service
        .store()
        .get_schedule(bot.id, sid)
        .unwrap()
        .unwrap()
        .handled_until;

    let mut ws = server.connect_bot(bot_id).await;
    read_until(&mut ws, is("replayed")).await;
    // The owner is in the middle of a conversation with their own choices.
    send(
        &mut ws,
        json!({"type":"start","model":"sonnet","mode":"acceptEdits","effort":"high"}),
    )
    .await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"Hello"})).await;
    read_until(&mut ws, is("result")).await;
    let first_pid = server.pid();
    // A conversation to continue: the fake's `init` named it `fake-session`; the row has it.
    let (code, started) = server.run_now(bot_id, sid).await;
    assert_eq!(code, 200, "{started}");
    assert_eq!(started["started"], true);

    let events = read_until(&mut ws, is_scheduled("ended")).await;
    // Nothing of the old process is told: no `exited`.
    assert!(!events.iter().any(|e| e["type"] == "exited"), "{events:?}");
    let begun = events
        .iter()
        .position(|e| is_scheduled("started")(e))
        .expect("started");
    let user = events
        .iter()
        .position(|e| e["type"] == "user")
        .expect("the prompt");
    assert!(begun < user);
    let started = &events[begun];
    assert_eq!(started["schedule_id"], sid);
    assert_eq!(started["manual"], true);
    let due = started["due"].as_str().unwrap();
    assert_eq!(due.len(), 16, "{due}");
    let text = events[user]["text"].as_str().unwrap();
    // The prompt of a run is rendered like any other message (Issue #1433), though the web does not use it.
    assert!(events[user]["html"].is_string(), "{:?}", events[user]);
    assert!(
        text.starts_with(&format!(
            "[serpiff scheduled run · {due}]\nCheck the pull requests.\n\n---\n"
        )),
        "{text}"
    );
    assert!(text.ends_with("end your reply with the single word NO_REPLY."));
    // The unattended process's `init` carries neither its model nor `dontAsk`.
    let init = events.iter().find(|e| e["type"] == "init").expect("init");
    assert_eq!(
        (init["model"].clone(), init["permission_mode"].clone()),
        (json!(""), json!(""))
    );
    assert_eq!(init["session_id"], "fake-session");
    assert!(
        !events
            .iter()
            .any(|e| e["type"] == "mode" || e["type"] == "model")
    );
    assert!(events.iter().any(|e| e["type"] == "assistant"));
    let ended = events.last().unwrap();
    assert_eq!(ended["outcome"], "ok", "{ended}");
    assert_eq!(ended["schedule_id"], sid);
    assert_eq!(ended["due"], started["due"]);
    assert_eq!(ended["manual"], true);
    assert_eq!(ended["denials"], json!([]));
    assert!(ended.get("reason").is_none() && ended.get("disabled").is_none());

    // The process of the run had the unattended arguments, in the bot's folder.
    let argv = server.argv();
    assert_eq!(
        argv[0],
        format!("cwd={}", dir.canonicalize().unwrap().display())
    );
    let value = |flag: &str| {
        let at = argv
            .iter()
            .position(|a| a == flag)
            .unwrap_or_else(|| panic!("{flag}: {argv:?}"));
        argv[at + 1].clone()
    };
    assert_eq!(value("--permission-mode"), "dontAsk");
    assert_eq!(value("--settings"), serpiff_core::bot::UNATTENDED_SETTINGS);
    assert_eq!(value("--setting-sources"), "project,local");
    assert!(argv.iter().any(|a| a == "--strict-mcp-config"));
    assert_eq!(value("--resume"), "fake-session");
    // The chat's own choice of model and effort.
    assert_eq!(value("--model"), "sonnet");
    assert_eq!(value("--effort"), "high");
    // That process is gone, quietly, and the first one before it.
    wait_until_dead(first_pid).await;
    let run_pid = server.pid();
    assert_ne!(run_pid, first_pid);
    wait_until_dead(run_pid).await;

    // The history and the last run are recorded.
    server.wait_run_over(bot_id, sid).await;
    let list = server.schedule_list(bot_id).await;
    assert_eq!(list[0]["running"], false);
    assert_eq!(list[0]["last_run"]["outcome"], "ok");
    assert_eq!(list[0]["last_run"]["manual"], true);
    assert_eq!(list[0]["last_run"]["due"], started["due"]);
    let (code, runs) = server
        .api(
            "GET",
            &format!("/api/bots/{bot_id}/schedules/{sid}/runs"),
            None,
            true,
        )
        .await;
    assert_eq!(code, 200);
    assert_eq!(runs.as_array().unwrap().len(), 1);
    assert!(runs[0]["ended_at"].is_string() && runs[0]["started_at"].is_string());
    // A manual run leaves the occurrences alone.
    let schedule = server
        .service
        .store()
        .get_schedule(bot.id, sid)
        .unwrap()
        .unwrap();
    assert_eq!(schedule.handled_until, handled_before);

    // The web has not been told anything of the chat's own mode: the replay still has it.
    let mut again = server.connect_bot(bot_id).await;
    let replay = read_until(&mut again, is("replayed")).await;
    let replayed = replay.last().unwrap();
    assert_eq!(replayed["running"], false);
    // The fake's own `init` of the owner's process said `default`; the run's `dontAsk` never
    // got into what the chat has.
    assert_eq!(replayed["permission_mode"], "default");
    assert_eq!(replayed["model"], "fake-model");
    assert!(replay.iter().any(is_scheduled("started")) && replay.iter().any(is_scheduled("ended")));
    // (A newer connection replaced the first.)
    let mut ws = again;

    // The next message of the owner starts a process with the usual arguments, resuming.
    send(&mut ws, json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":"fake-session","fork":false}})).await;
    read_until(&mut ws, is("init")).await;
    wait_for("the new process's argv", || {
        server.argv().iter().any(|a| a == "--resume")
            && !server.argv().iter().any(|a| a == "dontAsk")
    })
    .await;
    let argv = server.argv();
    let at = argv.iter().position(|a| a == "--settings").unwrap();
    assert_eq!(argv[at + 1], serpiff_core::bot::BOT_SETTINGS);
    assert!(
        !argv
            .iter()
            .any(|a| a == "--strict-mcp-config" || a == "--setting-sources")
    );
    let at = argv.iter().position(|a| a == "--permission-mode").unwrap();
    assert_eq!(argv[at + 1], "default");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_run_with_no_conversation_begins_one_with_the_bots_defaults() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let sid = server.make_schedule(bot.id.0, "Look.").await;
    assert_eq!(
        server
            .service
            .store()
            .get_claude_chat(chat)
            .unwrap()
            .unwrap()
            .claude_session_id,
        None
    );
    let (code, _) = server.run_now(bot.id.0, sid).await;
    assert_eq!(code, 200);
    server.wait_run_over(bot.id.0, sid).await;
    let argv = server.argv();
    let value = |flag: &str| argv[argv.iter().position(|a| a == flag).unwrap() + 1].clone();
    assert_eq!(
        (
            value("--model"),
            value("--effort"),
            value("--permission-mode")
        ),
        (
            "opus".to_string(),
            "medium".to_string(),
            "dontAsk".to_string()
        )
    );
    assert!(!argv.iter().any(|a| a == "--resume"));
    // The conversation it made is the chat's.
    assert_eq!(
        server
            .service
            .store()
            .get_claude_chat(chat)
            .unwrap()
            .unwrap()
            .claude_session_id
            .as_deref(),
        Some("fake-session")
    );
    // No one was connected: the answer is waiting, though no process is.
    assert_eq!(server.bot_claude(bot.id.0).await, json!("done"));
    // The chat's name was not made from the run's prompt.
    assert_eq!(
        server
            .service
            .store()
            .get_claude_chat(chat)
            .unwrap()
            .unwrap()
            .title,
        None
    );
    // Connecting clears the mark.
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.bot_claude(bot.id.0).await, Value::Null);
}

#[tokio::test]
async fn a_quiet_run_sets_no_done_and_a_denied_one_lists_what_was_denied() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let quiet = server.make_schedule(id, "A quietrun please.").await;
    let denied = server.make_schedule(id, "A denyrun please.").await;

    assert_eq!(server.run_now(id, quiet).await.0, 200);
    server.wait_run_over(id, quiet).await;
    let list = server.schedule_list(id).await;
    assert_eq!(list[0]["last_run"]["outcome"], "no_reply");
    // No bell, no mark.
    assert_eq!(server.bot_claude(id).await, Value::Null);

    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, denied).await.0, 200);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let ended = events.last().unwrap();
    assert_eq!(ended["outcome"], "denied", "{ended}");
    assert_eq!(
        ended["denials"],
        json!([{"tool":"Edit","target":"SOUL.md"},{"tool":"Bash","target":"touch t.txt"}])
    );
    server.wait_run_over(id, denied).await;
    let list = server.schedule_list(id).await;
    assert_eq!(list[1]["last_run"]["outcome"], "denied");
    assert_eq!(list[1]["last_run"]["denials"][0]["target"], "SOUL.md");
    assert_eq!(list[1]["consecutive_failures"], 0);
    // Connected while it ended: nothing is marked.
    assert_eq!(server.bot_claude(id).await, Value::Null);
    drop(ws);
    // Unseen, a denied run is a normal answer.
    assert_eq!(server.run_now(id, denied).await.0, 200);
    wait_for("the second run", || {
        server
            .service
            .store()
            .list_schedule_runs(denied)
            .unwrap()
            .len()
            == 2
            && server.service.store().list_schedule_runs(denied).unwrap()[0]
                .outcome
                .is_some()
    })
    .await;
    server.wait_run_over(id, denied).await;
    assert_eq!(server.bot_claude(id).await, json!("done"));
}

#[tokio::test]
async fn a_failed_run_says_why_counts_and_raises_the_alert() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A failrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let ended = events.last().unwrap();
    assert_eq!(ended["outcome"], "failed");
    assert_eq!(ended["reason"], "it broke badly");
    assert!(ended.get("disabled").is_none());
    server.wait_run_over(id, sid).await;
    let list = server.schedule_list(id).await;
    assert_eq!(list[0]["consecutive_failures"], 1);
    assert_eq!(list[0]["last_run"]["outcome"], "failed");
    assert_eq!(list[0]["last_run"]["reason"], "it broke badly");
    let (_, bots) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(bots[0]["schedule_alert"], true);
    let (code, _) = server
        .api(
            "POST",
            &format!("/api/bots/{id}/schedules/seen"),
            None,
            true,
        )
        .await;
    assert_eq!(code, 204);
    let (_, bots) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(bots[0]["schedule_alert"], false);
}

#[tokio::test]
async fn a_run_that_does_not_answer_is_stopped_after_its_time() {
    let server = serve(Some("tok")).await;
    server
        .hub
        .set_unattended_timeout(Duration::from_millis(600));
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A stallrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let pid = loop {
        let pid = server.recorded("pid").trim().parse::<u32>();
        if let Ok(pid) = pid {
            break pid;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let ended = events.last().unwrap();
    assert_eq!(
        (ended["outcome"].clone(), ended["reason"].clone()),
        (json!("failed"), json!("timeout"))
    );
    wait_until_dead(pid).await;
    assert!(!events.iter().any(|e| e["type"] == "exited"));
}

// -- The ends of runs are carried across a start of the same conversation (docs/design.md §77,
// Issue #1384) -------------------------------------------------------------------------------

/// The `ends` of the `started` among `events` (empty when it has none).
fn started_ends(events: &[Value]) -> Vec<Value> {
    let started = events
        .iter()
        .rev()
        .find(|e| e["type"] == "started")
        .expect("a started");
    started
        .get("ends")
        .map(|e| e.as_array().unwrap().clone())
        .unwrap_or_default()
}

/// The owner's `start` of `session` (a resume), read until its `init`.
async fn resume_start(ws: &mut Ws, session: &str, fork: bool) -> Vec<Value> {
    send(
        ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id":session,"fork":fork}}),
    )
    .await;
    read_until(ws, is("init")).await
}

/// Makes a bot whose chat has had one failed run, with a transcript of the conversation that
/// has the run's marker message (as the real `claude` writes it, under the uuid it was sent
/// with). Returns the server, the connection, the bot, its schedule, its folder and the marker's
/// uuid.
async fn a_bot_after_a_failed_run() -> (Server, Ws, i64, i64, PathBuf, String) {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A failrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let marker = events
        .iter()
        .find(|e| e["type"] == "user")
        .expect("the run's prompt")["uuid"]
        .as_str()
        .expect("the marker has a uuid")
        .to_string();
    server.wait_run_over(id, sid).await;
    let dir = server.bot_dir(&bot);
    server.write_chain_in(
        &dir,
        "fake-session",
        &[
            ("user", &marker, None, "[serpiff scheduled run] A failrun."),
            ("assistant", "a-run", Some(&marker), "it broke"),
        ],
    );
    (server, ws, id, sid, dir, marker)
}

#[tokio::test]
async fn an_owners_resume_carries_the_runs_ends_and_a_reconnect_replays_them() {
    let (server, mut ws, id, sid, _dir, marker) = a_bot_after_a_failed_run().await;
    let events = resume_start(&mut ws, "fake-session", false).await;
    let ends = started_ends(&events);
    assert_eq!(ends.len(), 1, "{events:?}");
    let end = &ends[0];
    assert_eq!(end["trigger"], "schedule");
    assert_eq!(end["outcome"], "failed");
    assert_eq!(end["reason"], "it broke badly");
    assert_eq!(end["manual"], true);
    assert_eq!(end["denials"], json!([]));
    assert_eq!(end["schedule_id"], sid);
    assert_eq!(end["due"].as_str().unwrap().len(), 16);
    // The line goes after the run's own message, which the history has under the same uuid.
    assert_eq!(end["after"], json!(marker));
    let history = events.iter().find(|e| e["type"] == "history").unwrap();
    assert!(
        history["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "user" && e["uuid"] == json!(marker)),
        "{history}"
    );
    // The `ended` of the run does not come again after the start.
    assert!(!events.iter().any(is_scheduled("ended")), "{events:?}");

    // A page that connects later is replayed the `started` with the same ends.
    let mut again = server.connect_bot(id).await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert_eq!(started_ends(&replay), ends, "{replay:?}");
    assert!(!replay.iter().any(is_scheduled("ended")), "{replay:?}");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_run_that_failed_before_its_prompt_goes_after_the_last_message() {
    let (server, mut ws, id, sid, dir, _marker) = a_bot_after_a_failed_run().await;
    // The owner continues the conversation; its history ends with their message `u-two`.
    server.write_chain_in(&dir, "fake-session", CHAIN);
    resume_start(&mut ws, "fake-session", false).await;
    // The folder is gone: the run fails before anything is sent.
    let moved = server.bots.join("away");
    std::fs::rename(&dir, &moved).unwrap();
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    assert_eq!(
        events.last().unwrap()["reason"],
        "bot_folder_missing",
        "{events:?}"
    );
    server.wait_run_over(id, sid).await;
    std::fs::rename(&moved, &dir).unwrap();

    let events = resume_start(&mut ws, "fake-session", false).await;
    let ends = started_ends(&events);
    assert_eq!(ends.len(), 2, "{ends:?}");
    // The first run's end (it came before this history) carried too, and the new one is last.
    assert_eq!(ends[1]["reason"], "bot_folder_missing");
    assert_eq!(ends[1]["after"], "u-two");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn the_ends_are_carried_again_and_a_later_run_is_added_after_them() {
    let (server, mut ws, id, sid, dir, marker) = a_bot_after_a_failed_run().await;
    let first = started_ends(&resume_start(&mut ws, "fake-session", false).await);
    assert_eq!(first.len(), 1);
    // Another start of the same conversation: still there.
    let second = started_ends(&resume_start(&mut ws, "fake-session", false).await);
    assert_eq!(second, first);

    // A later run goes after the owner's start, and is told as it always was.
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let later = events
        .iter()
        .find(|e| e["type"] == "user")
        .expect("the second run's prompt")["uuid"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(later, marker);
    server.wait_run_over(id, sid).await;
    // A page that connects now is replayed the `started` with the first end and, after it, the
    // second run's `ended`: no end twice.
    let mut again = server.connect_bot(id).await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert_eq!(started_ends(&replay), first, "{replay:?}");
    assert_eq!(
        replay.iter().filter(|e| is_scheduled("ended")(e)).count(),
        1
    );

    server.write_chain_in(
        &dir,
        "fake-session",
        &[
            ("user", &marker, None, "one"),
            ("assistant", "a-one", Some(&marker), "x"),
            ("user", &later, Some("a-one"), "two"),
            ("assistant", "a-two", Some(&later), "y"),
        ],
    );
    let third = started_ends(&resume_start(&mut again, "fake-session", false).await);
    assert_eq!(third.len(), 2, "{third:?}");
    assert_eq!(third[0], first[0]);
    assert_eq!(third[1]["after"], json!(later));
    assert_eq!(third[1]["reason"], "it broke badly");
    server.hub.stop_all().await;
}

/// The folder is moved away and the schedule is run: the run fails before it sends anything.
/// Returns where the folder went (it is put back by the caller).
async fn fail_a_run_before_its_prompt(
    server: &Server,
    ws: &mut Ws,
    id: i64,
    sid: i64,
    dir: &Path,
) -> PathBuf {
    let moved = server.bots.join("away");
    std::fs::rename(dir, &moved).unwrap();
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let events = read_until(ws, is_scheduled("ended")).await;
    assert_eq!(events.last().unwrap()["reason"], "bot_folder_missing");
    server.wait_run_over(id, sid).await;
    moved
}

#[tokio::test]
async fn an_owners_live_message_is_what_a_run_that_fails_before_its_prompt_goes_after() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A failrun please.").await;
    let dir = server.bot_dir(&bot);
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"Hello"})).await;
    let events = read_until(&mut ws, is("result")).await;
    let said = events[0]["uuid"].as_str().expect("a uuid").to_string();
    let moved = fail_a_run_before_its_prompt(&server, &mut ws, id, sid, &dir).await;
    std::fs::rename(&moved, &dir).unwrap();
    // The history cannot be read (there is no transcript): the id the chat has is what counts.
    let events = resume_start(&mut ws, "fake-session", false).await;
    let ends = started_ends(&events);
    assert_eq!(ends.len(), 1, "{events:?}");
    assert_eq!(ends[0]["after"], json!(said));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_resume_whose_history_cannot_be_read_still_knows_the_last_message() {
    let (server, mut ws, id, sid, dir, marker) = a_bot_after_a_failed_run().await;
    resume_start(&mut ws, "fake-session", false).await;
    // The transcript is gone: the next start of the conversation has no history.
    let cwd = dir.canonicalize().unwrap();
    let file = serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd)
        .join("fake-session.jsonl");
    std::fs::remove_file(&file).unwrap();
    let events = resume_start(&mut ws, "fake-session", false).await;
    assert!(events.iter().any(is("history_unavailable")), "{events:?}");
    let moved = fail_a_run_before_its_prompt(&server, &mut ws, id, sid, &dir).await;
    std::fs::rename(&moved, &dir).unwrap();
    let ends = started_ends(&resume_start(&mut ws, "fake-session", false).await);
    assert_eq!(ends.len(), 2, "{ends:?}");
    assert_eq!(ends[1]["reason"], "bot_folder_missing");
    assert_eq!(ends[1]["after"], json!(marker));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_rewinds_restart_carries_the_ends() {
    let (server, mut ws, _id, _sid, dir, marker) = a_bot_after_a_failed_run().await;
    server.write_chain_in(
        &dir,
        "fake-session",
        &[
            ("user", &marker, None, "run"),
            ("assistant", "a1", Some(&marker), "x"),
            ("user", "u-two", Some("a1"), "second question"),
            ("assistant", "a2", Some("u-two"), "y"),
        ],
    );
    let first = started_ends(&resume_start(&mut ws, "fake-session", false).await);
    assert_eq!(first.len(), 1);
    send(&mut ws, rewind("u-two", true, false)).await;
    let events = read_until(&mut ws, is("rewound")).await;
    assert_eq!(started_ends(&events), first, "{events:?}");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_branch_drops_the_ends() {
    let (server, mut ws, ..) = a_bot_after_a_failed_run().await;
    let events = resume_start(&mut ws, "fake-session", true).await;
    assert!(started_ends(&events).is_empty(), "{events:?}");
    // They are gone for good: continuing the first conversation again has none.
    let events = resume_start(&mut ws, "fake-session", false).await;
    assert!(started_ends(&events).is_empty(), "{events:?}");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn another_conversation_drops_the_ends() {
    let (server, mut ws, ..) = a_bot_after_a_failed_run().await;
    let events = resume_start(&mut ws, "other", false).await;
    assert!(started_ends(&events).is_empty(), "{events:?}");
    // And back to the first one: they are gone, not only left out of the other start.
    let events = resume_start(&mut ws, "fake-session", false).await;
    assert!(started_ends(&events).is_empty(), "{events:?}");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_new_conversation_drops_the_ends() {
    let (server, mut ws, ..) = a_bot_after_a_failed_run().await;
    start(&mut ws).await;
    let events = read_until(&mut ws, is("init")).await;
    assert!(started_ends(&events).is_empty(), "{events:?}");
    let events = resume_start(&mut ws, "fake-session", false).await;
    assert!(started_ends(&events).is_empty(), "{events:?}");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_stop_drops_the_ends() {
    let (server, mut ws, id, ..) = a_bot_after_a_failed_run().await;
    resume_start(&mut ws, "fake-session", false).await;
    // A stop is "New chat": the conversation is forgotten, and its ends with it.
    send(&mut ws, json!({"type":"stop"})).await;
    read_until(&mut ws, is("stopped")).await;
    let events = resume_start(&mut ws, "fake-session", false).await;
    assert!(started_ends(&events).is_empty(), "{events:?}");
    let mut again = server.connect_bot(id).await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert!(started_ends(&replay).is_empty(), "{replay:?}");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_run_whose_process_ends_fails_with_its_exit() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "An exitrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let ended = events.last().unwrap();
    assert_eq!(ended["outcome"], "failed");
    assert_eq!(ended["reason"], "exited: claude exited with code 3");
    assert!(!events.iter().any(|e| e["type"] == "exited"));
}

#[tokio::test]
async fn during_a_run_the_owners_changes_are_refused_but_interrupt_and_stop_work() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A stallrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    read_until(&mut ws, is("user")).await;
    // Busy while it goes, and one run at a time.
    assert_eq!(server.bot_claude(id).await, json!("busy"));
    let (code, body) = server.run_now(id, sid).await;
    assert_eq!(
        (code, &body["code"]),
        (409, &json!("schedule_running")),
        "{body}"
    );
    assert_eq!(server.schedule_list(id).await[0]["running"], true);

    for message in [
        json!({"type":"send","text":"hello"}),
        json!({"type":"start","model":"opus","mode":"default"}),
        json!({"type":"set_model","model":"sonnet"}),
        json!({"type":"set_mode","mode":"plan"}),
        json!({"type":"set_effort","effort":"low"}),
        json!({"type":"rewind","user_message_id":"u","conversation":true,"files":false}),
        json!({"type":"rewind_preview","user_message_id":"u"}),
    ] {
        send(&mut ws, message.clone()).await;
        let error = read_until(&mut ws, is("error")).await.pop().unwrap();
        assert_eq!(
            (error["status"].clone(), error["code"].clone()),
            (json!(409), json!("scheduled_running")),
            "{message}"
        );
    }
    // Nothing of that reached the process, and the REST start is refused too.
    assert!(!server.recorded("stdin").contains("hello"));

    // `interrupt` ends the turn; the run is the owner's to cut short, so it is recorded as a
    // stop that is not a failure and sets no alert.
    send(&mut ws, json!({"type":"interrupt"})).await;
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let ended = events.last().unwrap();
    assert_eq!(
        (ended["outcome"].clone(), ended["reason"].clone()),
        (json!("failed"), json!("stopped"))
    );
    server.wait_run_over(id, sid).await;
    assert_eq!(server.schedule_list(id).await[0]["consecutive_failures"], 0);
    let (_, bots) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(bots[0]["schedule_alert"], false);
    // The chat is the owner's again.
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;

    // `stop` while a run goes ends it as failed, `stopped`.
    server.hub.stop_all().await;
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A stallrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    read_until(&mut ws, is("user")).await;
    send(&mut ws, json!({"type":"stop"})).await;
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let ended = events.last().unwrap();
    assert_eq!(
        (ended["outcome"].clone(), ended["reason"].clone()),
        (json!("failed"), json!("stopped"))
    );
    server.wait_run_over(id, sid).await;
    assert_eq!(server.bot_claude(id).await, Value::Null);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_run_now_is_refused_while_the_chat_is_busy() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "Look.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    let (code, body) = server.run_now(id, sid).await;
    assert_eq!((code, &body["code"]), (409, &json!("bot_busy")), "{body}");
    // Nothing was touched: the owner's process is still the one running.
    assert!(!server.argv().iter().any(|a| a == "dontAsk"));
    assert!(
        server
            .service
            .store()
            .list_schedule_runs(sid)
            .unwrap()
            .is_empty()
    );
    server.hub.stop_all().await;
}

// -- the scheduler's ticks --------------------------------------------------------------------

/// A clock a test moves.
fn clock_at(
    start: &str,
) -> (
    Arc<Mutex<jiff::Timestamp>>,
    impl Fn() -> jiff::Timestamp + Send + Sync + 'static,
) {
    let now = Arc::new(Mutex::new(start.parse::<jiff::Timestamp>().unwrap()));
    let read = Arc::clone(&now);
    (now, move || *read.lock().unwrap())
}

fn set_clock(now: &Arc<Mutex<jiff::Timestamp>>, to: &str) {
    *now.lock().unwrap() = to.parse().unwrap();
}

fn scheduler(server: &Server, start: &str) -> (Arc<Scheduler>, Arc<Mutex<jiff::Timestamp>>) {
    let (now, clock) = clock_at(start);
    let scheduler = Scheduler::with_clock(
        Arc::clone(&server.service),
        Arc::clone(&server.hub),
        jiff::tz::TimeZone::UTC,
        clock,
    );
    (scheduler, now)
}

fn daily_at(hour: i64, prompt: &str, handled_until: &str) -> NewSchedule {
    NewSchedule {
        timing: Timing::new(ScheduleKind::Daily, Some(0), Some(hour), None, None).unwrap(),
        prompt: prompt.to_string(),
        enabled: true,
        handled_until: handled_until.to_string(),
    }
}

fn outcomes(server: &Server, sid: i64) -> Vec<Option<RunOutcome>> {
    let mut runs = server.service.store().list_schedule_runs(sid).unwrap();
    runs.reverse();
    runs.into_iter().map(|r| r.outcome).collect()
}

#[tokio::test]
async fn a_tick_runs_what_is_due_once() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let store = server.service.store();
    let s = store
        .create_schedule(bot.id, &daily_at(9, "Look.", "2026-11-27T10:00:00Z"))
        .unwrap();
    let (scheduler, now) = scheduler(&server, "2026-11-28T08:59:59Z");
    // Not yet.
    scheduler.tick().await;
    assert!(store.list_schedule_runs(s.id).unwrap().is_empty());
    assert!(
        server
            .hub
            .running_schedule(ChatOwner::Bot(bot.id), server.bot_chat_id(bot.id.0))
            .is_none()
    );

    set_clock(&now, "2026-11-28T09:00:20Z");
    scheduler.tick().await;
    let runs = store.list_schedule_runs(s.id).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].due_at, "2026-11-28T09:00:00Z");
    assert!(!runs[0].manual && runs[0].started_at.is_some());
    assert_eq!(
        store
            .get_schedule(bot.id, s.id)
            .unwrap()
            .unwrap()
            .handled_until,
        "2026-11-28T09:00:00Z"
    );
    server.wait_run_over(bot.id.0, s.id).await;
    assert_eq!(outcomes(&server, s.id), [Some(RunOutcome::Ok)]);
    // The prompt carries the local (here UTC) wall time of the occurrence.
    assert!(
        server
            .recorded("stdin")
            .contains("[serpiff scheduled run · 2026-11-28 09:00]")
    );
    // The same occurrence is not run twice.
    set_clock(&now, "2026-11-28T09:02:00Z");
    scheduler.tick().await;
    scheduler.tick().await;
    assert_eq!(outcomes(&server, s.id).len(), 1);
    // Tomorrow's is.
    set_clock(&now, "2026-11-29T09:00:05Z");
    scheduler.tick().await;
    server.wait_run_over(bot.id.0, s.id).await;
    wait_for("tomorrow's run", || {
        outcomes(&server, s.id).len() == 2 && outcomes(&server, s.id)[1].is_some()
    })
    .await;
    // A disabled one is not looked at.
    store
        .update_schedule(
            bot.id,
            s.id,
            &serpiff_core::store::ScheduleUpdate {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
    set_clock(&now, "2026-11-30T09:00:05Z");
    scheduler.tick().await;
    assert_eq!(outcomes(&server, s.id).len(), 2);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn an_occurrence_later_than_its_grace_is_skipped_as_missed_and_older_ones_are_dropped() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let store = server.service.store();
    let daily = store
        .create_schedule(bot.id, &daily_at(9, "Look.", "2026-11-20T00:00:00Z"))
        .unwrap();
    let hourly = store
        .create_schedule(
            bot.id,
            &NewSchedule {
                timing: Timing::new(ScheduleKind::Hourly, Some(30), None, None, None).unwrap(),
                prompt: "Hourly.".into(),
                enabled: true,
                handled_until: "2026-11-27T00:00:00Z".into(),
            },
        )
        .unwrap();
    // The server was away for days: 21:00 is 12 hours after 09:00 and a bit, the hourly's
    // latest is 20:30, 30 minutes ago (inside its hour).
    let (scheduler, now) = scheduler(&server, "2026-11-28T21:00:01Z");
    scheduler.tick().await;
    // The daily one: only the latest (this morning's) is recorded, and it is late.
    assert_eq!(
        outcomes(&server, daily.id),
        [Some(RunOutcome::SkippedMissed)]
    );
    let runs = store.list_schedule_runs(daily.id).unwrap();
    assert_eq!(runs[0].due_at, "2026-11-28T09:00:00Z");
    assert_eq!(
        store
            .get_schedule(bot.id, daily.id)
            .unwrap()
            .unwrap()
            .handled_until,
        "2026-11-28T09:00:00Z"
    );
    // The hourly one is in its grace: it runs.
    assert_eq!(
        store.list_schedule_runs(hourly.id).unwrap()[0].due_at,
        "2026-11-28T20:30:00Z"
    );
    server.wait_run_over(bot.id.0, hourly.id).await;
    // Looking again changes nothing.
    scheduler.tick().await;
    assert_eq!(outcomes(&server, daily.id).len(), 1);
    // Within 12 hours the daily one still runs.
    set_clock(&now, "2026-11-29T20:59:00Z");
    scheduler.tick().await;
    wait_for("the daily run", || {
        store.list_schedule_runs(daily.id).unwrap().len() == 2
    })
    .await;
    server.wait_run_over(bot.id.0, daily.id).await;
    assert_eq!(
        outcomes(&server, daily.id),
        [Some(RunOutcome::SkippedMissed), Some(RunOutcome::Ok)]
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_busy_bot_makes_the_run_wait_and_the_next_occurrence_skips_it() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let store = server.service.store();
    let s = store
        .create_schedule(
            bot.id,
            &NewSchedule {
                timing: Timing::new(ScheduleKind::Hourly, Some(0), None, None, None).unwrap(),
                prompt: "Hourly.".into(),
                enabled: true,
                handled_until: "2026-11-28T08:00:00Z".into(),
            },
        )
        .unwrap();
    // The owner is mid-answer.
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;

    let (scheduler, now) = scheduler(&server, "2026-11-28T09:00:10Z");
    scheduler.tick().await;
    // Pending: nothing recorded, nothing touched.
    assert!(store.list_schedule_runs(s.id).unwrap().is_empty());
    assert!(!server.argv().iter().any(|a| a == "dontAsk"));
    set_clock(&now, "2026-11-28T09:30:00Z");
    scheduler.tick().await;
    assert!(store.list_schedule_runs(s.id).unwrap().is_empty());
    // 10:00 comes and the bot is still busy: 09:00 is skipped, 10:00 waits.
    set_clock(&now, "2026-11-28T10:00:05Z");
    scheduler.tick().await;
    let runs = store.list_schedule_runs(s.id).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(
        (runs[0].outcome, runs[0].due_at.as_str()),
        (Some(RunOutcome::SkippedBusy), "2026-11-28T09:00:00Z")
    );
    assert_eq!(
        store
            .get_schedule(bot.id, s.id)
            .unwrap()
            .unwrap()
            .handled_until,
        "2026-11-28T09:00:00Z"
    );
    // The bot is free (the owner interrupts): the waiting 10:00 runs.
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is("result")).await;
    set_clock(&now, "2026-11-28T10:10:00Z");
    scheduler.tick().await;
    wait_for("the 10:00 run", || {
        store.list_schedule_runs(s.id).unwrap().len() == 2
    })
    .await;
    let runs = store.list_schedule_runs(s.id).unwrap();
    assert_eq!(runs[0].due_at, "2026-11-28T10:00:00Z");
    server.wait_run_over(id, s.id).await;
    assert_eq!(
        outcomes(&server, s.id),
        [Some(RunOutcome::SkippedBusy), Some(RunOutcome::Ok)]
    );
    // A skip does not touch the failure count.
    assert_eq!(
        store
            .get_schedule(bot.id, s.id)
            .unwrap()
            .unwrap()
            .consecutive_failures,
        0
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn one_run_at_a_time_per_bot_oldest_first_and_bots_run_side_by_side() {
    let server = serve(Some("tok")).await;
    let (ann, _) = server.make_bot("Ann");
    let (bob, _) = server.make_bot("Bob");
    let store = server.service.store();
    let early = store
        .create_schedule(ann.id, &daily_at(8, "Early.", "2026-11-27T00:00:00Z"))
        .unwrap();
    let late = store
        .create_schedule(ann.id, &daily_at(9, "Late.", "2026-11-27T00:00:00Z"))
        .unwrap();
    let other = store
        .create_schedule(bob.id, &daily_at(9, "Bobs.", "2026-11-27T00:00:00Z"))
        .unwrap();
    let (scheduler, now) = scheduler(&server, "2026-11-28T09:05:00Z");
    scheduler.tick().await;
    // Ann's older one began; her second waits. Bob's began too.
    assert_eq!(store.list_schedule_runs(early.id).unwrap().len(), 1);
    assert!(store.list_schedule_runs(late.id).unwrap().is_empty());
    assert_eq!(store.list_schedule_runs(other.id).unwrap().len(), 1);
    server.wait_run_over(ann.id.0, early.id).await;
    server.wait_run_over(bob.id.0, other.id).await;
    set_clock(&now, "2026-11-28T09:06:00Z");
    scheduler.tick().await;
    server.wait_run_over(ann.id.0, late.id).await;
    assert_eq!(outcomes(&server, late.id), [Some(RunOutcome::Ok)]);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_once_schedule_goes_after_its_run_and_after_being_missed() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let store = server.service.store();
    let once = |at: &str, prompt: &str| NewSchedule {
        timing: Timing::new(ScheduleKind::Once, None, None, None, Some(at)).unwrap(),
        prompt: prompt.into(),
        enabled: true,
        handled_until: "2026-11-27T00:00:00Z".into(),
    };
    let ran = store
        .create_schedule(bot.id, &once("2026-11-28T09:00", "A failrun please."))
        .unwrap();
    // Made before it was due, and the server was away: the occurrence is long past its grace.
    let mut old = once("2026-11-20T09:00", "Old.");
    old.handled_until = "2026-11-19T00:00:00Z".into();
    let missed = store.create_schedule(bot.id, &old).unwrap();
    let (scheduler, _now) = scheduler(&server, "2026-11-28T09:00:30Z");
    scheduler.tick().await;
    // The missed one: recorded, then gone.
    assert!(store.get_schedule_by_id(missed.id).unwrap().is_none());
    // The one that ran: gone after its run, whatever the outcome; the alert stays for the owner.
    wait_for("the once schedule to go", || {
        store.get_schedule_by_id(ran.id).unwrap().is_none()
    })
    .await;
    let summaries = store.bot_schedule_summaries().unwrap();
    assert!(summaries[&bot.id].alert);
    assert_eq!(summaries[&bot.id].schedules, 0);
    // Its prompt told the bot that this is the single run.
    assert!(server.recorded("stdin").contains("Your owner asked for this to run once, at 2026-11-28 09:00. This is that single run; it will not repeat."));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn five_failures_in_a_row_turn_the_schedule_off_and_say_so() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let store = server.service.store();
    let s = store
        .create_schedule(
            bot.id,
            &NewSchedule {
                timing: Timing::new(ScheduleKind::Hourly, Some(0), None, None, None).unwrap(),
                prompt: "A failrun please.".into(),
                enabled: true,
                handled_until: "2026-11-28T07:00:00Z".into(),
            },
        )
        .unwrap();
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    let (scheduler, now) = scheduler(&server, "2026-11-28T08:00:05Z");
    for hour in 8..13 {
        set_clock(&now, &format!("2026-11-28T{hour:02}:00:05Z"));
        scheduler.tick().await;
        let events = read_until(&mut ws, is_scheduled("ended")).await;
        let ended = events.last().unwrap();
        assert_eq!(ended["outcome"], "failed");
        // Only the fifth says it turned the schedule off.
        assert_eq!(
            ended.get("disabled").is_some(),
            hour == 12,
            "{hour}: {ended}"
        );
        server.wait_run_over(id, s.id).await;
    }
    let got = store.get_schedule(bot.id, s.id).unwrap().unwrap();
    assert!(!got.enabled);
    assert_eq!(got.consecutive_failures, 5);
    assert!(store.bot_schedule_summaries().unwrap()[&bot.id].alert);
    // It does not run again.
    set_clock(&now, "2026-11-28T13:00:05Z");
    scheduler.tick().await;
    assert_eq!(outcomes(&server, s.id).len(), 5);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn deleting_a_schedule_while_it_runs_lets_the_run_end_without_recording() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A stallrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    read_until(&mut ws, is("user")).await;
    let (code, _) = server
        .api(
            "DELETE",
            &format!("/api/bots/{id}/schedules/{sid}"),
            None,
            true,
        )
        .await;
    assert_eq!(code, 204);
    send(&mut ws, json!({"type":"interrupt"})).await;
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    assert_eq!(events.last().unwrap()["schedule_id"], sid);
    let chat = server.bot_chat_id(id);
    let owner = ChatOwner::Bot(bot.id);
    wait_for("the chat to be free", || {
        server.hub.running_schedule(owner, chat).is_none()
    })
    .await;
    assert!(
        server
            .service
            .store()
            .list_schedule_runs(sid)
            .unwrap()
            .is_empty()
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn runs_cut_by_a_stop_are_failed_when_the_scheduler_starts() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let store = server.service.store();
    let s = store
        .create_schedule(bot.id, &daily_at(9, "Look.", "2026-11-27T00:00:00Z"))
        .unwrap();
    let run = store
        .start_schedule_run(s.id, "2026-11-28T09:00:00Z", false)
        .unwrap()
        .unwrap();
    let (scheduler, _now) = scheduler(&server, "2026-11-28T08:00:00Z");
    scheduler.sweep_interrupted().await;
    let runs = store.list_schedule_runs(s.id).unwrap();
    assert_eq!(runs[0].id, run);
    assert_eq!(
        (runs[0].outcome, runs[0].detail.as_deref()),
        (Some(RunOutcome::Failed), Some("interrupted"))
    );
    assert_eq!(
        store
            .get_schedule(bot.id, s.id)
            .unwrap()
            .unwrap()
            .consecutive_failures,
        1
    );
    assert!(store.bot_schedule_summaries().unwrap()[&bot.id].alert);
}

#[tokio::test]
async fn a_chat_mid_run_is_not_marked_for_resuming_after_a_quit() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A stallrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    read_until(&mut ws, is("user")).await;
    // The run answers (busy), yet it is not one of the chats a quit would mark.
    assert_eq!(server.bot_claude(id).await, json!("busy"));
    assert!(server.hub.interrupted_chat_count() == 0);
    server.hub.stop_all().await;
}

// -- review fixes of the first version -----------------------------------------------------------

#[tokio::test]
async fn a_new_chat_while_the_folder_is_prepared_wins_and_nothing_is_started() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let id = bot.id.0;
    let owner = ChatOwner::Bot(bot.id);
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"Hello"})).await;
    read_until(&mut ws, is("result")).await;
    let first_pid = server.pid();
    let store = server.service.store();
    assert!(
        store
            .get_claude_chat(chat)
            .unwrap()
            .unwrap()
            .claude_session_id
            .is_some()
    );

    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    server
        .hub
        .set_unattended_gate(Arc::clone(&reached), Arc::clone(&go));
    let hub = Arc::clone(&server.hub);
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        "Look.".into(),
    );
    let task = tokio::spawn(async move {
        hub.begin_unattended(owner, chat, &cwd, &command, run)
            .await
            .map_err(|_| ())
            .unwrap()
    });
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();
    // New chat, in the window between the chat being taken and its process being replaced.
    server.hub.end_conversation(owner, chat).await;
    assert_eq!(
        store
            .get_claude_chat(chat)
            .unwrap()
            .unwrap()
            .claude_session_id,
        None
    );
    go.notify_one();
    let handle = task.await.unwrap();
    let report = handle.finish(Path::new("/"), |_| async { false }).await;
    assert_eq!(report.reason.as_deref(), Some("stopped"));
    // Nothing was resumed: no process of the run, and the conversation stays forgotten.
    assert!(!server.argv().iter().any(|a| a == "dontAsk"));
    assert_eq!(server.pid(), first_pid);
    assert_eq!(
        store
            .get_claude_chat(chat)
            .unwrap()
            .unwrap()
            .claude_session_id,
        None
    );
    assert!(server.hub.running_schedule(owner, chat).is_none());
    server.hub.stop_all().await;
}

/// An `interrupt` that comes before the run's process is up reaches nothing of the run: a real
/// failure after it is still recorded as a failure, not as a stop.
#[tokio::test]
async fn an_interrupt_before_the_process_is_up_does_not_turn_a_failure_into_a_stop() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    server
        .hub
        .set_unattended_gate(Arc::clone(&reached), Arc::clone(&go));
    let hub = Arc::clone(&server.hub);
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        "A failrun please.".into(),
    );
    let task = tokio::spawn(async move {
        hub.begin_unattended(owner, chat, &cwd, &command, run)
            .await
            .map_err(|_| ())
            .unwrap()
    });
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();
    send(&mut ws, json!({"type":"interrupt"})).await;
    // The interrupt is handled in order with the next message: a refused one is answered after it.
    send(&mut ws, json!({"type":"send","text":"x"})).await;
    read_until(&mut ws, is("error")).await;
    go.notify_one();
    let handle = task.await.unwrap();
    let report = handle.finish(Path::new("/"), |_| async { false }).await;
    assert_eq!(report.outcome, RunOutcome::Failed);
    assert_ne!(report.reason.as_deref(), Some("stopped"));
    server.hub.stop_all().await;
}

/// The end of a run the owner stopped is told before the chat is let go for the next run, even
/// while the first run's record is still being written (docs/design.md §77, #1379): the web keys
/// runs by schedule and due, so a `started` of the next run must not come before it.
#[tokio::test]
async fn a_stopped_run_ends_before_the_next_run_of_the_same_due_starts() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run_of = |prompt: &str| {
        serpiff_server::claude_chat::UnattendedRun::schedule(
            1,
            "2026-11-28 09:00".into(),
            true,
            prompt.into(),
        )
    };
    let first = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, run_of("A stallrun please."))
        .await
        .map_err(|_| ())
        .unwrap();
    // The process is up and the run is working.
    read_until(&mut ws, is("user")).await;

    let in_record = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let finishing = {
        let (in_record, release) = (Arc::clone(&in_record), Arc::clone(&release));
        tokio::spawn(async move {
            first
                .finish(Path::new("/"), |_| async move {
                    in_record.notify_one();
                    release.notified().await;
                    false
                })
                .await
        })
    };
    // The owner starts a new chat: the run is stopped and the conversation forgotten. This is
    // awaited rather than a WebSocket `stop` sent: a sent `stop` leaves the chat `stopping`
    // until its clean-up (reap, forget) is done, and `begin_unattended` refuses it as busy.
    // Once this returns, the stop is done but the record is not: a fixed point in time.
    server.hub.end_conversation(owner, chat).await;
    tokio::time::timeout(TIMEOUT, in_record.notified())
        .await
        .unwrap();
    // The first run's record is not written yet; the chat is the owner's again, so the next run
    // of the same schedule and due begins.
    let second = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, run_of("A quietrun please."))
        .await
        .map_err(|_| ())
        .expect("the stopped run let go of the chat before its record");
    release.notify_one();
    let report = finishing.await.unwrap();
    assert_eq!(report.reason.as_deref(), Some("stopped"));
    let report = second.finish(Path::new("/"), |_| async { false }).await;
    assert_eq!(report.outcome, RunOutcome::NoReply);

    let events = read_until(&mut ws, |e| {
        is_scheduled("ended")(e) && e["reason"] != json!("stopped")
    })
    .await;
    let runs: Vec<(String, Value, Value)> = events
        .iter()
        .filter(|e| e["type"] == "scheduled_run")
        .map(|e| {
            (
                e["phase"].as_str().unwrap().to_string(),
                e["outcome"].clone(),
                e["reason"].clone(),
            )
        })
        .collect();
    let stopped = ("ended".to_string(), json!("failed"), json!("stopped"));
    // The first `started` was read before; the first end comes before the second start.
    let at = |want: &(String, Value, Value)| runs.iter().position(|r| r == want);
    let started = ("started".to_string(), Value::Null, Value::Null);
    let first_end = at(&stopped).expect("the stopped run's end was told");
    let second_start = at(&started).expect("the next run's start was told");
    assert!(first_end < second_start, "{runs:?}");
    assert_eq!(runs.last().unwrap().1, json!("no_reply"), "{runs:?}");
    server.hub.stop_all().await;
}

/// A New chat that comes after the run's result, while its record is written, forgets the
/// conversation the run was in: the run's end is neither told (the screen was emptied) nor kept.
#[tokio::test]
async fn a_run_whose_conversation_is_forgotten_during_its_record_tells_no_end() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    // The run has its result; the owner starts a new chat before the record is written.
    let report = run_forgotten_during_its_record(&server, &bot, chat, "A failrun please.").await;
    assert_eq!(report.outcome, RunOutcome::Failed);
    // Nothing of the run's end reached the screen, and a new page's replay has none.
    let late = tokio::time::timeout(
        Duration::from_millis(500),
        read_until(&mut ws, is_scheduled("ended")),
    )
    .await;
    assert!(late.is_err(), "{late:?}");
    let mut again = server.connect_bot(bot.id.0).await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert!(!replay.iter().any(is_scheduled("ended")), "{replay:?}");
    server.hub.stop_all().await;
}

/// Runs `prompt` unattended in the bot's chat, and forgets the
/// conversation (a New chat) after the run's result while its record is written.
async fn run_forgotten_during_its_record(
    server: &Server,
    bot: &serpiff_core::store::BotRecord,
    chat: ChatId,
    prompt: &str,
) -> serpiff_server::claude_chat::RunReport {
    let owner = ChatOwner::Bot(bot.id);
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        prompt.into(),
    );
    let handle = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, run)
        .await
        .map_err(|_| ())
        .unwrap();
    let in_record = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let finishing = {
        let (in_record, release) = (Arc::clone(&in_record), Arc::clone(&release));
        tokio::spawn(async move {
            handle
                .finish(Path::new("/"), |_| async move {
                    in_record.notify_one();
                    release.notified().await;
                    false
                })
                .await
        })
    };
    tokio::time::timeout(TIMEOUT, in_record.notified())
        .await
        .unwrap();
    server.hub.end_conversation(owner, chat).await;
    release.notify_one();
    finishing.await.unwrap()
}

/// A run that reports, ended after its conversation was forgotten during its record, sets no
/// unread mark: the answer it points at is gone (docs/design.md §77). No page is connected.
#[tokio::test]
async fn a_reporting_run_whose_conversation_is_forgotten_during_its_record_marks_nothing() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let report = run_forgotten_during_its_record(&server, &bot, chat, "A failrun please.").await;
    assert_eq!(report.outcome, RunOutcome::Failed);
    assert_eq!(server.bot_claude(bot.id.0).await, Value::Null);
    server.hub.stop_all().await;
}

/// A quiet run ended after its conversation was forgotten does not bring back the unread mark
/// the owner had not seen before the run: that mark's answers are gone too. No page is connected.
#[tokio::test]
async fn a_quiet_run_whose_conversation_is_forgotten_during_its_record_does_not_bring_back_the_mark()
 {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    // A run with no forget marks its answer, so the next run has a mark to bring back.
    let owner = ChatOwner::Bot(bot.id);
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let first = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        "A failrun please.".into(),
    );
    let handle = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, first)
        .await
        .map_err(|_| ())
        .unwrap();
    handle.finish(Path::new("/"), |_| async { false }).await;
    assert_eq!(server.bot_claude(bot.id.0).await, json!("done"));
    let report = run_forgotten_during_its_record(&server, &bot, chat, "A quietrun please.").await;
    assert_eq!(report.outcome, RunOutcome::NoReply);
    assert_eq!(server.bot_claude(bot.id.0).await, Value::Null);
    server.hub.stop_all().await;
}

/// A stopped run's end is told before its record: a drop while the record is written tells no
/// second one (`cancelled`), and its `on_cancel` is not called (the record has begun and writes
/// the result), though the drop's own clean-up still happens.
#[tokio::test]
async fn a_stopped_run_dropped_during_its_record_tells_its_end_once() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run_of = |prompt: &str| {
        serpiff_server::claude_chat::UnattendedRun::schedule(
            1,
            "2026-11-28 09:00".into(),
            true,
            prompt.into(),
        )
    };
    let mut first = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, run_of("A stallrun please."))
        .await
        .map_err(|_| ())
        .unwrap();
    let cancelled = Arc::new(Mutex::new(None));
    let seen = Arc::clone(&cancelled);
    first.on_cancel(move |report| *seen.lock().unwrap() = Some(report));
    read_until(&mut ws, is("user")).await;
    let in_record = Arc::new(tokio::sync::Notify::new());
    let finishing = {
        let in_record = Arc::clone(&in_record);
        tokio::spawn(async move {
            first
                .finish(Path::new("/"), |_| async move {
                    in_record.notify_one();
                    std::future::pending::<bool>().await
                })
                .await
        })
    };
    server.hub.end_conversation(owner, chat).await;
    tokio::time::timeout(TIMEOUT, in_record.notified())
        .await
        .unwrap();
    // The task is cancelled in the record: the handle is dropped there.
    finishing.abort();
    assert!(finishing.await.unwrap_err().is_cancelled());
    assert!(cancelled.lock().unwrap().is_none());
    // Events come in order: a run after it, whose end is read, shows everything told before.
    let second = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, run_of("A quietrun please."))
        .await
        .map_err(|_| ())
        .unwrap();
    second.finish(Path::new("/"), |_| async { false }).await;
    let events = read_until(&mut ws, |e| {
        is_scheduled("ended")(e) && e["reason"] != json!("stopped")
    })
    .await;
    let ends: Vec<Value> = events
        .iter()
        .filter(|e| is_scheduled("ended")(e))
        .map(|e| e["reason"].clone())
        .collect();
    assert_eq!(ends, vec![json!("stopped"), Value::Null], "{events:?}");
    server.hub.stop_all().await;
}

/// A run that ended on its own and is dropped while its record is written does not write
/// `cancelled` over the record that goes on (docs/design.md §77).
#[tokio::test]
async fn a_run_dropped_during_its_record_does_not_write_cancelled() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let run = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        "A quietrun please.".into(),
    );
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let mut handle = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, run)
        .await
        .map_err(|_| ())
        .unwrap();
    let cancelled = Arc::new(Mutex::new(None));
    let seen = Arc::clone(&cancelled);
    handle.on_cancel(move |report| *seen.lock().unwrap() = Some(report));
    let in_record = Arc::new(tokio::sync::Notify::new());
    let finishing = {
        let in_record = Arc::clone(&in_record);
        tokio::spawn(async move {
            handle
                .finish(Path::new("/"), |_| async move {
                    in_record.notify_one();
                    std::future::pending::<bool>().await
                })
                .await
        })
    };
    tokio::time::timeout(TIMEOUT, in_record.notified())
        .await
        .unwrap();
    finishing.abort();
    assert!(finishing.await.unwrap_err().is_cancelled());
    // The drop still lets go of the chat.
    assert!(server.hub.running_schedule(owner, chat).is_none());
    assert!(cancelled.lock().unwrap().is_none());
    // The end told to the web is still `cancelled`.
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    assert_eq!(events.last().unwrap()["reason"], json!("cancelled"));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_run_that_is_dropped_ends_as_cancelled_and_frees_the_chat() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let run = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        "A stallrun please.".into(),
    );
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let mut handle = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, run)
        .await
        .map_err(|_| ())
        .unwrap();
    let cancelled = Arc::new(Mutex::new(None));
    let seen = Arc::clone(&cancelled);
    handle.on_cancel(move |report| *seen.lock().unwrap() = Some(report));
    read_until(&mut ws, is("user")).await;
    let pid = loop {
        if let Ok(pid) = server.recorded("pid").trim().parse::<u32>() {
            break pid;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    drop(handle);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let ended = events.last().unwrap();
    assert_eq!(
        (ended["outcome"].clone(), ended["reason"].clone()),
        (json!("failed"), json!("cancelled"))
    );
    wait_until_dead(pid).await;
    assert!(server.hub.running_schedule(owner, chat).is_none());
    let report = cancelled
        .lock()
        .unwrap()
        .clone()
        .expect("the record was told");
    assert_eq!(report.reason.as_deref(), Some("cancelled"));
    // The ended line is kept for a replay, so a later page does not see a lone `started`.
    let mut again = server.connect_bot(bot.id.0).await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert!(replay.iter().any(is_scheduled("ended")));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_conversation_another_process_has_open_is_not_resumed_by_a_run() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "Look.").await;
    // The chat has a conversation, and another Claude Code process has it open.
    server
        .service
        .store()
        .claim_claude_chat_session_id(chat, BOT_CONVERSATION)
        .unwrap();
    server.write_chain_in(
        &server.service.bot_cwd(&bot.folder),
        BOT_CONVERSATION,
        &[
            ("user", "u1", None, "hello"),
            ("assistant", "a1", Some("u1"), "hi"),
        ],
    );
    register_other_process(&server, BOT_CONVERSATION);
    let (code, body) = server.run_now(id, sid).await;
    assert_eq!((code, &body["code"]), (409, &json!("bot_busy")), "{body}");
    // Nothing started, nothing recorded, no mark.
    assert!(server.recorded("argv").is_empty());
    assert!(
        server
            .service
            .store()
            .list_schedule_runs(sid)
            .unwrap()
            .is_empty()
    );
    assert!(
        server
            .hub
            .running_schedule(ChatOwner::Bot(bot.id), chat)
            .is_none()
    );
    // A scheduled one waits as for a busy chat.
    let store = server.service.store();
    let s = store
        .create_schedule(bot.id, &daily_at(9, "Look.", "2026-11-27T00:00:00Z"))
        .unwrap();
    let (scheduler, _now) = scheduler(&server, "2026-11-28T09:00:30Z");
    scheduler.tick().await;
    assert!(store.list_schedule_runs(s.id).unwrap().is_empty());
    assert!(server.recorded("argv").is_empty());
}

#[tokio::test]
async fn a_quiet_run_leaves_an_answer_the_owner_had_not_seen() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let ok = server.make_schedule(id, "Look.").await;
    let quiet = server.make_schedule(id, "A quietrun please.").await;
    assert_eq!(server.run_now(id, ok).await.0, 200);
    server.wait_run_over(id, ok).await;
    assert_eq!(server.bot_claude(id).await, json!("done"));
    assert_eq!(server.run_now(id, quiet).await.0, 200);
    server.wait_run_over(id, quiet).await;
    assert_eq!(server.bot_claude(id).await, json!("done"));
    // Looking at the chat clears it, and then a quiet run leaves nothing.
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    drop(ws);
    assert_eq!(server.run_now(id, quiet).await.0, 200);
    wait_for("the third run", || {
        server
            .service
            .store()
            .list_schedule_runs(quiet)
            .unwrap()
            .len()
            == 2
    })
    .await;
    server.wait_run_over(id, quiet).await;
    assert_eq!(server.bot_claude(id).await, Value::Null);
}

#[tokio::test]
async fn what_a_run_asks_is_denied_at_once_and_never_shown() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "An askrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    assert!(
        !events.iter().any(|e| e["type"] == "permission_request"),
        "{events:?}"
    );
    assert_eq!(events.last().unwrap()["outcome"], "ok");
    assert!(server.recorded("stdin").contains("\"behavior\":\"deny\""));
    // An answer from the web during a run is refused like the other changes.
    let sid = server.make_schedule(id, "A stallrun please.").await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    read_until(&mut ws, is("user")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-ask","allow":true}),
    )
    .await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "scheduled_running");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn the_commands_a_run_tells_are_not_the_folders() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A cmdsrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    assert!(
        !events.iter().any(|e| e["type"] == "commands"),
        "{events:?}"
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_run_the_owner_stopped_is_not_a_failure_and_frees_the_chat_at_once() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A stallrun please.").await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    read_until(&mut ws, is("user")).await;
    send(&mut ws, json!({"type":"stop"})).await;
    read_until(&mut ws, is_scheduled("ended")).await;
    // The very next start is not refused.
    start(&mut ws).await;
    let events = read_until(&mut ws, |e| e["type"] == "init" || e["type"] == "error").await;
    assert_eq!(events.last().unwrap()["type"], "init", "{events:?}");
    server.wait_run_over(id, sid).await;
    let list = server.schedule_list(id).await;
    assert_eq!(list[0]["last_run"]["outcome"], "failed");
    assert_eq!(list[0]["last_run"]["reason"], "stopped");
    assert_eq!(list[0]["consecutive_failures"], 0);
    let (_, bots) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(bots[0]["schedule_alert"], false);
    // The conversation was forgotten: the replay has no lone end of a run.
    let mut again = server.connect_bot(id).await;
    let replay = read_until(&mut again, is("replayed")).await;
    assert!(!replay.iter().any(is_scheduled("ended")), "{replay:?}");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_shutdown_records_nothing_of_a_run_and_the_next_start_fails_it_as_interrupted() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let sid = server.make_schedule(id, "A stallrun please.").await;
    assert_eq!(server.run_now(id, sid).await.0, 200);
    let store = server.service.store();
    wait_for("the run row", || {
        store.list_schedule_runs(sid).unwrap().len() == 1
    })
    .await;
    server.hub.stop_all().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let runs = store.list_schedule_runs(sid).unwrap();
    assert_eq!(runs[0].outcome, None, "{runs:?}");
    let (scheduler, _now) = scheduler(&server, "2026-11-28T08:00:00Z");
    scheduler.sweep_interrupted().await;
    let runs = store.list_schedule_runs(sid).unwrap();
    assert_eq!(
        (runs[0].outcome, runs[0].detail.as_deref()),
        (Some(RunOutcome::Failed), Some("interrupted"))
    );
}

#[tokio::test]
async fn a_once_schedule_that_did_not_run_tells_the_owner() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let store = server.service.store();
    let once = |at: &str, handled: &str| NewSchedule {
        timing: Timing::new(ScheduleKind::Once, None, None, None, Some(at)).unwrap(),
        prompt: "Look.".into(),
        enabled: true,
        handled_until: handled.into(),
    };
    // Missed: the alert is set when it is deleted.
    let missed = store
        .create_schedule(bot.id, &once("2026-11-20T09:00", "2026-11-19T00:00:00Z"))
        .unwrap();
    let (scheduler, now) = scheduler(&server, "2026-11-28T09:00:30Z");
    scheduler.tick().await;
    assert!(store.get_schedule_by_id(missed.id).unwrap().is_none());
    assert!(store.bot_schedule_summaries().unwrap()[&bot.id].alert);
    store.clear_schedule_alert(bot.id).unwrap();

    // Waiting for a busy bot for longer than its grace: skipped as busy, deleted, alert.
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    let waiting = store
        .create_schedule(bot.id, &once("2026-11-28T10:00", "2026-11-28T09:00:00Z"))
        .unwrap();
    set_clock(&now, "2026-11-28T10:00:30Z");
    scheduler.tick().await;
    assert!(store.get_schedule_by_id(waiting.id).unwrap().is_some());
    set_clock(&now, "2026-11-28T21:00:00Z");
    scheduler.tick().await;
    assert!(store.get_schedule_by_id(waiting.id).unwrap().is_some());
    set_clock(&now, "2026-11-28T22:30:00Z");
    scheduler.tick().await;
    assert!(store.get_schedule_by_id(waiting.id).unwrap().is_none());
    assert!(store.bot_schedule_summaries().unwrap()[&bot.id].alert);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn turning_on_a_once_schedule_checks_its_time_again() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let store = server.service.store();
    let past = store
        .create_schedule(
            bot.id,
            &NewSchedule {
                timing: Timing::new(
                    ScheduleKind::Once,
                    None,
                    None,
                    None,
                    Some("2020-01-01T00:00"),
                )
                .unwrap(),
                prompt: "Look.".into(),
                enabled: false,
                handled_until: "2019-01-01T00:00:00Z".into(),
            },
        )
        .unwrap();
    let uri = format!("/api/bots/{}/schedules/{}", bot.id.0, past.id);
    let (code, body) = server
        .api("PATCH", &uri, Some(json!({"enabled":true})), true)
        .await;
    assert_eq!(
        (code, &body["code"]),
        (400, &json!("invalid_schedule")),
        "{body}"
    );
    assert!(
        !store
            .get_schedule(bot.id, past.id)
            .unwrap()
            .unwrap()
            .enabled
    );
    // Other changes of it are not held to that.
    let (code, _) = server
        .api("PATCH", &uri, Some(json!({"prompt":"New"})), true)
        .await;
    assert_eq!(code, 200);
}

#[tokio::test]
async fn a_run_that_ends_late_does_not_touch_the_run_or_turn_that_came_after_it() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let id = bot.id.0;
    let owner = ChatOwner::Bot(bot.id);
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run = |schedule_id: i64| {
        serpiff_server::claude_chat::UnattendedRun::schedule(
            schedule_id,
            "2026-11-28 09:00".into(),
            true,
            "A stallrun please.".into(),
        )
    };
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;

    // Run A, which the owner stops; its record is slow.
    let a = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, run(1))
        .await
        .map_err(|_| ())
        .unwrap();
    read_until(&mut ws, is("user")).await;
    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    let (r, g) = (Arc::clone(&reached), Arc::clone(&go));
    let a_task = tokio::spawn(async move {
        a.finish(Path::new("/"), move |_| async move {
            r.notify_one();
            g.notified().await;
            false
        })
        .await
    });
    send(&mut ws, json!({"type":"stop"})).await;
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();

    // While A is being recorded, run B takes the chat.
    // (The owner's stop may still be finishing; a run is simply tried again, as the scheduler's.)
    let b = loop {
        match server
            .hub
            .begin_unattended(owner, chat, &cwd, &command, run(2))
            .await
        {
            Ok(b) => break b,
            Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
        }
    };
    go.notify_one();
    a_task.await.unwrap();
    // B's mark and its refusal of the owner's changes survive A's end.
    assert_eq!(server.hub.running_schedule(owner, chat), Some(2));
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    let error = read_until(&mut ws, is("error")).await.pop().unwrap();
    assert_eq!(error["code"], "scheduled_running");
    // And B ends by its own end (a stop of it), not by a wait for its timeout.
    server.hub.end_conversation(owner, chat).await;
    let report = tokio::time::timeout(
        Duration::from_secs(5),
        b.finish(Path::new("/"), |_| async { false }),
    )
    .await
    .expect("B ended at its stop");
    assert_eq!(report.reason.as_deref(), Some("stopped"));

    // The owner's own turn after a stop is not marked idle by the end of a run before it.
    let c = server
        .hub
        .begin_unattended(owner, chat, &cwd, &command, run(3))
        .await
        .map_err(|_| ())
        .unwrap();
    let (r, g) = (Arc::clone(&reached), Arc::clone(&go));
    let c_task = tokio::spawn(async move {
        c.finish(Path::new("/"), move |_| async move {
            r.notify_one();
            g.notified().await;
            false
        })
        .await
    });
    send(&mut ws, json!({"type":"stop"})).await;
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    assert_eq!(server.bot_claude(id).await, json!("busy"));
    go.notify_one();
    c_task.await.unwrap();
    assert_eq!(
        server.bot_claude(id).await,
        json!("busy"),
        "the owner's turn is still going"
    );
    server.hub.stop_all().await;
}

// == Workers of bots (docs/design.md §80, Issue #1349) ========================

use serpiff_core::store::{BotId, WorkerEnd, WorkerRecord};
use serpiff_server::bot_workers::WorkerReporter;

impl Server {
    /// The worker rows of `bot`.
    fn workers(&self, bot: BotId) -> Vec<WorkerRecord> {
        self.service.store().list_bot_workers(bot).unwrap()
    }

    /// The reports waiting for `bot`.
    fn reports(&self, bot: BotId) -> Vec<WorkerRecord> {
        self.service.store().list_worker_reports(bot).unwrap()
    }

    /// What `SERPIFF_BOT_ID` was in the fake `claude` that ran in `cwd`.
    fn bot_id_env(&self, cwd: &Path) -> String {
        let cwd = cwd.canonicalize().unwrap();
        let mangled = cwd.display().to_string().replace('/', "_");
        self.recorded(&format!("botid.{mangled}"))
            .trim()
            .to_string()
    }

    /// A reporter that looks again after 100 ms (busy) / 300 ms (failed).
    fn reporter(&self) -> Arc<WorkerReporter> {
        WorkerReporter::with_intervals(
            Arc::clone(&self.service),
            Arc::clone(&self.hub),
            jiff::tz::TimeZone::UTC,
            Duration::from_millis(100),
            Duration::from_millis(300),
        )
    }

    /// Starts a worker for `bot` through the REST start (the session is made a Develop one).
    async fn start_worker(&self, bot: BotId, text: &str) -> (u16, Value) {
        self.make_develop();
        self.api_start(json!({"text": text, "bot_id": bot.0})).await
    }
}

/// Waits until `bot` has a report of `end` for the worker (a row that is not armed any more).
async fn wait_for_report(server: &Server, bot: BotId) -> WorkerRecord {
    wait_for("a worker report", || !server.reports(bot).is_empty()).await;
    server.reports(bot).remove(0)
}

#[tokio::test]
async fn a_bots_claude_has_its_id_and_every_other_claude_has_none() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    // Even when serpiffd's own environment has one, a session's chat does not pass it on.
    server.hub.set_inherited_env("SERPIFF_BOT_ID", "999");
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    assert_eq!(
        server.bot_id_env(&server.bot_dir(&bot)),
        bot.id.0.to_string()
    );
    let mut session_ws = server.connect().await;
    read_until(&mut session_ws, is("replayed")).await;
    start(&mut session_ws).await;
    read_until(&mut session_ws, is("init")).await;
    assert_eq!(server.bot_id_env(&server.worktree), "unset");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_bots_unattended_run_has_its_id_too() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let handle = server
        .hub
        .begin_unattended(
            ChatOwner::Bot(bot.id),
            chat,
            &cwd,
            &command,
            serpiff_server::claude_chat::UnattendedRun::schedule(
                1,
                "2026-11-28 09:00".into(),
                true,
                "quietrun".into(),
            ),
        )
        .await
        .map_err(|_| ())
        .unwrap();
    handle.finish(&cwd, |_| async { false }).await;
    assert_eq!(server.bot_id_env(&cwd), bot.id.0.to_string());
    server.hub.stop_all().await;
}

#[tokio::test]
async fn start_with_a_bot_arms_a_worker_and_says_so_to_the_worker_and_in_the_row() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let (code, body) = server
        .start_worker(bot.id, "Do #55 stage 2\nand the rest\nlastwords")
        .await;
    assert_eq!(code, 200, "{body}");
    // Nothing is said when nothing was refused.
    assert!(body.get("notes").is_none(), "{body}");
    wait_for("the worker's prompt", || {
        server.recorded("stdin").contains("lastwords")
    })
    .await;
    // The worker is told who asked and that its last message is the report.
    let stdin = server.recorded("stdin");
    assert!(
        stdin.contains("the bot \\\"Ann\\\" asked for this work"),
        "{stdin}"
    );
    assert!(stdin.contains("your last message is given to it as your report"));
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Finished));
    assert_eq!(report.ask, "Do #55 stage 2");
    assert_eq!(report.repo, "o/r");
    assert_eq!(report.branch, "feature");
    assert_eq!(report.last_message, "Opened PR https://example.com/pull/1");
    assert_eq!(
        report.name,
        server.worktree.file_name().unwrap().to_string_lossy()
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn an_id_that_is_no_bot_arms_nothing_and_a_failed_start_arms_nothing() {
    let server = serve(Some("tok")).await;
    server.make_develop();
    let (code, body) = server
        .api_start(json!({"text":"hello","bot_id": 4242}))
        .await;
    assert_eq!(code, 200, "{body}");
    let notes = body["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 1);
    assert!(notes[0].as_str().unwrap().contains("4242"), "{body}");
    // The text the worker got has no line about a bot.
    wait_for("the prompt", || server.recorded("stdin").contains("hello")).await;
    assert!(!server.recorded("stdin").contains("asked for this work"));
    server
        .hub
        .end_conversation(server.sid(), server.chat())
        .await;

    // A start that is refused arms nothing: the chat is running.
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server
        .api_start(json!({"text":"again","bot_id": bot.id.0}))
        .await;
    assert_eq!(code, 200);
    let (code, body) = server
        .api_start(json!({"text":"second","bot_id": bot.id.0}))
        .await;
    assert_eq!((code, body["code"].clone()), (409, json!("running")));
    assert_eq!(server.workers(bot.id).len(), 1);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_request_is_told_once_and_what_the_owner_does_afterwards_is_not() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server.start_worker(bot.id, "Work\nlastwords").await;
    assert_eq!(code, 200);
    wait_for_report(&server, bot.id).await;
    // The owner goes on in the chat: another answer is nobody's report.
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(&mut ws, json!({"type":"send","text":"and more"})).await;
    read_until(&mut ws, is("result")).await;
    send(&mut ws, json!({"type":"stop"})).await;
    read_until(&mut ws, is("stopped")).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(server.reports(bot.id).len(), 1);
    assert_eq!(server.workers(bot.id).len(), 1);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_worker_is_not_finished_while_a_task_runs_or_a_permission_waits() {
    let server = serve(Some("tok")).await;
    server.hub.set_worker_grace(Duration::from_millis(500));
    let (bot, _) = server.make_bot("Ann");
    // The turn is over at once, a background task ends two seconds later, and nothing follows:
    // the grace passes and the worker has finished.
    let (code, _) = server.start_worker(bot.id, "Work\ntaskend").await;
    assert_eq!(code, 200);
    let mut ws = server.connect().await;
    read_until(&mut ws, is("result")).await;
    assert!(server.reports(bot.id).is_empty(), "a task is still running");
    let started = std::time::Instant::now();
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Finished));
    assert!(
        started.elapsed() >= Duration::from_millis(1500),
        "waited for the task and the grace"
    );
    server.hub.stop_session(server.sid()).await;

    // A permission waits: the worker is not finished, nor reported.
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server.start_worker(bot.id, "Work\nneedperm").await;
    assert_eq!(code, 200);
    let mut ws = server.connect().await;
    read_until(&mut ws, is("permission_request")).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(server.reports(bot.id).is_empty());
    assert_eq!(server.workers(bot.id).len(), 1);
    // The owner stops it: that is a report.
    send(&mut ws, json!({"type":"stop"})).await;
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Stopped));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_process_that_ends_by_itself_is_an_exit_and_shutting_down_is_nothing() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    // The process ends before it answers: the bot is told it exited.
    server.start_worker(bot.id, "Work\nexitrun").await;
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Exited));
    assert!(report.reason.unwrap_or_default().contains("code 3"));
    server.hub.stop_all().await;

    // Serpiffd stopping the processes is not a stop of the worker.
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server.start_worker(bot.id, "Work\nhang").await;
    assert_eq!(code, 200);
    let pid = server.pid();
    server.hub.stop_all().await;
    wait_until_dead(pid).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(server.reports(bot.id).is_empty());
    assert_eq!(server.workers(bot.id).len(), 1);
}

#[tokio::test]
async fn deleting_the_session_makes_the_report_before_it_goes() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server.start_worker(bot.id, "Work\nhang").await;
    assert_eq!(code, 200);
    server.hub.stop_session(server.sid()).await;
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Removed));
    assert_eq!(report.session_id, server.sid());
    // The report outlives the session.
    server.service.store().delete_session(server.sid()).unwrap();
    assert_eq!(server.reports(bot.id).len(), 1);

    // A chat the hub does not have is ended through its row.
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let chat = server.chat();
    server
        .service
        .store()
        .arm_worker(&serpiff_core::store::NewWorker {
            bot_id: bot.id,
            chat_id: chat,
            session_id: server.sid(),
            name: "w".into(),
            repo: "o/r".into(),
            branch: "b".into(),
            path: "/w".into(),
            ask: "x".into(),
        })
        .unwrap();
    server.hub.stop_session(server.sid()).await;
    assert_eq!(server.reports(bot.id)[0].end, Some(WorkerEnd::Removed));
}

#[tokio::test]
async fn a_worker_that_is_resumed_after_a_restart_still_reports_and_one_that_is_not_is_interrupted()
{
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server.start_worker(bot.id, "Work\nhang").await;
    assert_eq!(code, 200);
    let chat = server.chat();
    let claude_session = server
        .service
        .store()
        .get_claude_chat(chat)
        .unwrap()
        .unwrap()
        .claude_session_id
        .unwrap();
    assert_eq!(claude_session, "fake-session");
    // The server goes (the processes are stopped, nothing is told).
    server.hub.stop_all().await;
    assert_eq!(server.workers(bot.id).len(), 1);
    assert!(server.reports(bot.id).is_empty());

    // The start's sweep leaves a chat whose resume may still be chosen, and takes the rest.
    serpiff_server::bot_workers::interrupt_left_behind(&server.service, &server.hub, vec![chat])
        .await;
    assert!(server.reports(bot.id).is_empty());
    serpiff_server::bot_workers::interrupt_left_behind(&server.service, &server.hub, vec![]).await;
    assert_eq!(server.reports(bot.id)[0].end, Some(WorkerEnd::Interrupted));
}

#[tokio::test]
async fn a_quit_mark_that_is_not_chosen_interrupts_its_worker() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server.start_worker(bot.id, "Work\nhang").await;
    assert_eq!(code, 200);
    let chat = server.chat();
    server
        .service
        .store()
        .put_chat_resumes(&[ChatResume {
            chat_id: chat,
            claude_session_id: "fake-session".into(),
            model: "opus".into(),
            mode: "default".into(),
            prompt: "go on".into(),
            kind: ChatResumeKind::Quit,
            state: ChatResumeState::Answering,
            effort: "medium".into(),
        }])
        .unwrap();
    server.hub.stop_all().await;
    let control = serpiff_server::ChatResumeControl::new();
    control.bind(Arc::clone(&server.service), Arc::clone(&server.hub));
    let (started, _) = control.resume_chosen(true, &[]).await;
    assert!(started.is_empty());
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Interrupted));
}

#[tokio::test]
async fn the_report_reaches_the_bot_as_one_run_and_is_deleted_when_it_is_given() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let reporter = server.reporter();
    let stop = CancellationToken::new();
    let task = Arc::clone(&reporter).spawn(stop.clone());

    let (code, _) = server.start_worker(bot.id, "Work\nlastwords").await;
    assert_eq!(code, 200);
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let started = events.iter().find(|e| is_scheduled("started")(e)).unwrap();
    assert_eq!(started["trigger"], "worker");
    assert!(started.get("schedule_id").is_none(), "{started}");
    assert_eq!(started["manual"], false);
    assert_eq!(started["workers"][0]["end"], "finished");
    assert_eq!(
        started["workers"][0]["name"],
        server
            .worktree
            .file_name()
            .unwrap()
            .to_string_lossy()
            .as_ref()
    );
    let ended = events.last().unwrap();
    assert_eq!(ended["trigger"], "worker");
    assert_eq!(ended["outcome"], "ok");
    // The text the bot was given: the marker, the worker, its last message, serpiff's words.
    let user = events.iter().find(|e| e["type"] == "user").unwrap();
    let text = user["text"].as_str().unwrap();
    assert!(text.starts_with("[serpiff worker report · "), "{text}");
    assert!(text.contains("## Worker "));
    assert!(text.contains("Asked: Work\n"));
    assert!(text.contains("Opened PR https://example.com/pull/1"));
    assert!(text.contains("\n---\nserpiff sent this because the workers above stopped"));
    assert!(server.reports(bot.id).is_empty());
    // The worker's own row is gone too: one delivery, nothing left.
    assert!(server.workers(bot.id).is_empty());
    // Nothing more comes of it.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        server
            .recorded("stdin")
            .matches("serpiff worker report")
            .count(),
        1
    );
    stop.cancel();
    task.await.unwrap();
    server.hub.stop_all().await;
}

/// A bot that is in a scheduled run is not skipped: the report waits for it, and is given once
/// the run is over.
#[tokio::test]
async fn a_report_waits_for_a_bot_that_is_in_a_scheduled_run_and_is_given_after_it() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    // The bot is in a scheduled run that never answers.
    let schedule_run = server
        .hub
        .begin_unattended(
            owner,
            chat,
            &cwd,
            &command,
            serpiff_server::claude_chat::UnattendedRun::schedule(
                1,
                "2026-11-28 09:00".into(),
                true,
                "A stallrun please.".into(),
            ),
        )
        .await
        .map_err(|_| ())
        .unwrap();
    let run_task = tokio::spawn(async move {
        schedule_run
            .finish(Path::new("/"), |_| async { false })
            .await
    });
    let store = server.service.store();
    store
        .arm_worker(&serpiff_core::store::NewWorker {
            bot_id: bot.id,
            chat_id: ChatId(101),
            session_id: SessionId(1),
            name: "first".into(),
            repo: "o/r".into(),
            branch: "b".into(),
            path: "/w".into(),
            ask: "quietrun".into(),
        })
        .unwrap();
    store
        .end_worker(ChatId(101), WorkerEnd::Finished, None)
        .unwrap();
    let reporter = server.reporter();
    // The bot is busy: the report stays, and a look again is due soon (not skipped).
    let wait = reporter.pass().await;
    assert!(wait.is_some_and(|w| w <= Duration::from_millis(100)));
    assert_eq!(server.reports(bot.id).len(), 1);
    // The owner interrupts the scheduled run; the report is given in a run of its own.
    send(&mut ws, json!({"type":"interrupt"})).await;
    let report = run_task.await.unwrap();
    assert_eq!(report.outcome, serpiff_core::store::RunOutcome::Failed);
    tokio::time::sleep(Duration::from_millis(150)).await;
    reporter.pass().await;
    let events = read_until(&mut ws, |e| {
        is_scheduled("ended")(e) && e["trigger"] == "worker"
    })
    .await;
    assert!(events.iter().any(|e| e["type"] == "user"
        && e["text"].as_str().unwrap().contains("## Worker first")));
    assert!(server.reports(bot.id).is_empty());
    server.hub.stop_all().await;
}

/// The second report that comes while a worker report is being given is neither folded into
/// that run nor lost.
#[tokio::test]
async fn a_report_that_comes_while_a_run_is_going_waits_for_the_next_run() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let store = server.service.store();
    let make = |chat: i64, name: &str, ask: &str| {
        store
            .arm_worker(&serpiff_core::store::NewWorker {
                bot_id: bot.id,
                chat_id: ChatId(chat),
                session_id: SessionId(1),
                name: name.into(),
                repo: "o/r".into(),
                branch: "b".into(),
                path: "/w".into(),
                ask: ask.into(),
            })
            .unwrap();
        store
            .end_worker(ChatId(chat), WorkerEnd::Finished, None)
            .unwrap();
    };
    // The first report makes the bot stall (its run is not over until the owner stops it).
    make(101, "first", "stallrun");
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let reporter = server.reporter();
    reporter.pass().await;
    read_until(&mut ws, is("user")).await;
    assert!(server.reports(bot.id).is_empty(), "given to the process");
    // A second report arrives meanwhile: the bot is busy, so it waits, whole.
    make(102, "second", "quietrun");
    let wait = reporter.pass().await;
    assert!(wait.is_some());
    assert_eq!(server.reports(bot.id).len(), 1);
    assert_eq!(server.reports(bot.id)[0].name, "second");
    // The owner stops the run: the next one gives the second report, once.
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is_scheduled("ended")).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    reporter.pass().await;
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let user = events.iter().find(|e| e["type"] == "user").unwrap();
    let text = user["text"].as_str().unwrap();
    assert!(text.contains("## Worker second"), "{text}");
    assert!(!text.contains("## Worker first"), "{text}");
    assert!(server.reports(bot.id).is_empty());
    let _ = owner;
    server.hub.stop_all().await;
}

/// A run that fails before the text reached the process keeps the report, marks the bot, and
/// goes on trying.
#[tokio::test]
async fn a_report_that_could_not_be_given_stays_marks_the_bot_and_is_tried_again() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let dir = server.bot_dir(&bot);
    let store = server.service.store();
    store
        .arm_worker(&serpiff_core::store::NewWorker {
            bot_id: bot.id,
            chat_id: ChatId(101),
            session_id: SessionId(1),
            name: "first".into(),
            repo: "o/r".into(),
            branch: "b".into(),
            path: "/w".into(),
            ask: "quietrun".into(),
        })
        .unwrap();
    store
        .end_worker(ChatId(101), WorkerEnd::Finished, None)
        .unwrap();
    // The bot's folder is gone: the run fails before anything is sent.
    let moved = dir.with_extension("away");
    std::fs::rename(&dir, &moved).unwrap();
    let reporter = server.reporter();
    reporter.pass().await;
    wait_for("the mark", || {
        server
            .service
            .store()
            .bot_schedule_summaries()
            .unwrap()
            .get(&bot.id)
            .is_some_and(|s| s.alert)
    })
    .await;
    assert_eq!(server.reports(bot.id).len(), 1);
    assert_eq!(server.recorded("stdin"), "");
    // The folder is back; the next try (after the failed interval) gives the report.
    std::fs::rename(&moved, &dir).unwrap();
    tokio::time::timeout(TIMEOUT, async {
        while !server.reports(bot.id).is_empty() {
            reporter.pass().await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the report was given after the failed interval");
    wait_for("the text", || {
        server.recorded("stdin").contains("serpiff worker report")
    })
    .await;
    server.hub.stop_all().await;
}

/// A stop or a New chat that comes while the run is being set up leaves the report for another
/// try, and does not mark the bot.
#[tokio::test]
async fn a_stop_while_the_run_is_set_up_leaves_the_report_for_the_next_try() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let store = server.service.store();
    store
        .arm_worker(&serpiff_core::store::NewWorker {
            bot_id: bot.id,
            chat_id: ChatId(101),
            session_id: SessionId(1),
            name: "first".into(),
            repo: "o/r".into(),
            branch: "b".into(),
            path: "/w".into(),
            ask: "quietrun".into(),
        })
        .unwrap();
    store
        .end_worker(ChatId(101), WorkerEnd::Finished, None)
        .unwrap();
    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    server
        .hub
        .set_unattended_gate(Arc::clone(&reached), Arc::clone(&go));
    let reporter = server.reporter();
    let pass = {
        let reporter = Arc::clone(&reporter);
        tokio::spawn(async move { reporter.pass().await })
    };
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();
    server.hub.end_conversation(owner, chat).await;
    go.notify_one();
    pass.await.unwrap();
    read_until(&mut ws, |e| {
        is_scheduled("ended")(e) && e["trigger"] == "worker"
    })
    .await;
    assert_eq!(server.reports(bot.id).len(), 1, "kept for the next try");
    assert!(
        !server
            .service
            .store()
            .bot_schedule_summaries()
            .unwrap()
            .get(&bot.id)
            .is_some_and(|s| s.alert)
    );
    server.hub.stop_all().await;
}

/// The last background task ends and the parent goes on by itself: the second `result` is the
/// report, not the first, and the grace timer is thrown away.
#[tokio::test]
async fn a_worker_whose_task_ends_and_who_goes_on_reports_the_later_result() {
    let server = serve(Some("tok")).await;
    // Long enough that only the continuation can end it.
    server.hub.set_worker_grace(Duration::from_secs(30));
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server.start_worker(bot.id, "Work\ntaskcont").await;
    assert_eq!(code, 200);
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Finished));
    assert_eq!(
        report.last_message,
        "The task is done: PR https://example.com/pull/2"
    );
    server.hub.stop_all().await;
}

/// A continuation of tools only (an empty `result`) does not blank what the worker said before.
#[tokio::test]
async fn an_empty_result_does_not_blank_the_last_message() {
    let server = serve(Some("tok")).await;
    server.hub.set_worker_grace(Duration::from_secs(30));
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server.start_worker(bot.id, "Work\ntaskempty").await;
    assert_eq!(code, 200);
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Finished));
    assert_eq!(report.last_message, "ok");
    server.hub.stop_all().await;
}

/// The owner went on with a chat by hand before answering the resume checklist: the worker is
/// still theirs to finish, whether the chat was chosen or not.
#[tokio::test]
async fn a_chat_the_owner_went_on_with_is_not_interrupted_by_the_checklist() {
    for chosen in [false, true] {
        let server = serve(Some("tok")).await;
        let (bot, _) = server.make_bot("Ann");
        let (code, _) = server.start_worker(bot.id, "Work\nhang").await;
        assert_eq!(code, 200);
        let chat = server.chat();
        server
            .service
            .store()
            .put_chat_resumes(&[ChatResume {
                chat_id: chat,
                claude_session_id: "fake-session".into(),
                model: "opus".into(),
                mode: "default".into(),
                prompt: "go on".into(),
                kind: ChatResumeKind::Quit,
                state: ChatResumeState::Answering,
                effort: "medium".into(),
            }])
            .unwrap();
        // The process of the chat is alive (the owner runs it); the checklist is answered now.
        let control = serpiff_server::ChatResumeControl::new();
        control.bind(Arc::clone(&server.service), Arc::clone(&server.hub));
        let chosen_chats: Vec<ChatId> = if chosen { vec![chat] } else { vec![] };
        let (_, handles) = control.resume_chosen(true, &chosen_chats).await;
        for handle in handles {
            let _ = handle.await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(server.reports(bot.id).is_empty(), "chosen = {chosen}");
        assert_eq!(server.workers(bot.id).len(), 1);
        server.hub.stop_all().await;
    }
}

/// Switching the chat to another conversation (not a fork) ends the worker; a fork does too.
#[tokio::test]
async fn switching_the_chat_to_another_conversation_stops_the_worker() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let (code, _) = server.start_worker(bot.id, "Work\nhang").await;
    assert_eq!(code, 200);
    let mut ws = server.connect().await;
    read_until(&mut ws, is("replayed")).await;
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default",
               "resume":{"session_id":"11111111-2222-4333-8444-555555555555","fork":false}}),
    )
    .await;
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Stopped));
    server.hub.stop_all().await;
}

/// An account error stops the process after its `result`: the bot is told it exited, not that
/// the worker finished.
#[tokio::test]
async fn an_account_error_is_an_exit_for_the_worker() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.start_worker(bot.id, "Work\nauthfail").await;
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Exited));
    assert_eq!(report.reason.as_deref(), Some("account_error"));
    server.hub.stop_all().await;
}

/// A quit that comes while a worker waits out the grace after its last task finishes it, with
/// what it had said.
#[tokio::test]
async fn a_quit_during_the_grace_finishes_the_worker() {
    let server = serve(Some("tok")).await;
    server.hub.set_worker_grace(Duration::from_secs(30));
    let (bot, _) = server.make_bot("Ann");
    server.start_worker(bot.id, "Work\ntaskend").await;
    let mut ws = server.connect().await;
    read_until(&mut ws, is("result")).await;
    // The task ends (two seconds later); the grace has begun.
    tokio::time::sleep(Duration::from_millis(2600)).await;
    assert!(server.reports(bot.id).is_empty());
    server.hub.stop_all().await;
    let report = server.reports(bot.id).remove(0);
    assert_eq!(report.end, Some(WorkerEnd::Finished));
    assert_eq!(report.last_message, "ok");
}

/// The account error stops the process with a background task still running: the worker is
/// reported as exited, not left armed.
#[tokio::test]
async fn an_account_error_with_a_task_running_is_still_an_exit() {
    let server = serve(Some("tok")).await;
    server.hub.set_worker_grace(Duration::from_secs(30));
    let (bot, _) = server.make_bot("Ann");
    server.start_worker(bot.id, "Work\nauthtask").await;
    let report = wait_for_report(&server, bot.id).await;
    assert_eq!(report.end, Some(WorkerEnd::Exited));
    assert_eq!(report.reason.as_deref(), Some("account_error"));
    server.hub.stop_all().await;
}

/// "Run now" while a bot's run of any kind is going says `schedule_running`, not `bot_busy`.
#[tokio::test]
async fn run_now_while_a_worker_report_run_is_going_is_schedule_running() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let (code, made) = server
        .api(
            "POST",
            &format!("/api/bots/{}/schedules", bot.id.0),
            Some(json!({"kind":"hourly","minute":5,"prompt":"p"})),
            true,
        )
        .await;
    assert_eq!(code, 200, "{made}");
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run = server
        .hub
        .begin_unattended(
            ChatOwner::Bot(bot.id),
            chat,
            &cwd,
            &command,
            serpiff_server::claude_chat::UnattendedRun {
                trigger: serpiff_server::claude_chat::Trigger::Worker {
                    at: "2026-11-28 14:05".into(),
                    workers: Vec::new(),
                },
                prompt: "A stallrun please.".into(),
            },
        )
        .await
        .map_err(|_| ())
        .unwrap();
    let (code, body) = server
        .api(
            "POST",
            &format!(
                "/api/bots/{}/schedules/{}/run",
                bot.id.0,
                made["id"].as_i64().unwrap()
            ),
            None,
            true,
        )
        .await;
    assert_eq!(
        (code, body["code"].clone()),
        (409, json!("schedule_running"))
    );
    drop(run);
    server.hub.stop_all().await;
}

/// The first look at the reports waits for the startup resumes (at most the given time).
#[tokio::test]
async fn the_first_look_at_the_reports_waits_for_the_resumes() {
    for resume_ends in [true, false] {
        let server = serve(Some("tok")).await;
        let (bot, _) = server.make_bot("Ann");
        let store = server.service.store();
        store
            .arm_worker(&serpiff_core::store::NewWorker {
                bot_id: bot.id,
                chat_id: ChatId(101),
                session_id: SessionId(1),
                name: "first".into(),
                repo: "o/r".into(),
                branch: "b".into(),
                path: "/w".into(),
                ask: "quietrun".into(),
            })
            .unwrap();
        store
            .end_worker(ChatId(101), WorkerEnd::Finished, None)
            .unwrap();
        let resume = tokio::spawn(async move {
            if resume_ends {
                tokio::time::sleep(Duration::from_millis(700)).await;
            } else {
                tokio::time::sleep(Duration::from_secs(600)).await;
            }
            true
        });
        let stop = CancellationToken::new();
        let task = server.reporter().spawn_after(
            stop.clone(),
            vec![resume],
            Duration::from_millis(if resume_ends { 5000 } else { 900 }),
        );
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(server.reports(bot.id).len(), 1, "not looked at yet");
        wait_for("the report to be given", || {
            server.reports(bot.id).is_empty()
        })
        .await;
        stop.cancel();
        task.await.unwrap();
        server.hub.stop_all().await;
    }
}

// == GitHub events for bots (docs/design.md §81, Issue #1350) =================

use serpiff_core::store::{
    GithubEventKind, GithubEventRecord, GithubRepos, GithubSettingsInput, NewGithubEvent,
};
use serpiff_server::bot_github_events::GithubReporter;

impl Server {
    /// A reporter of GitHub events that looks again after 100 ms (busy) / 300 ms (failed).
    fn github_reporter(&self) -> Arc<GithubReporter> {
        GithubReporter::with_intervals(
            Arc::clone(&self.service),
            Arc::clone(&self.hub),
            Arc::new(tokio::sync::Notify::new()),
            jiff::tz::TimeZone::UTC,
            Duration::from_millis(100),
            Duration::from_millis(300),
        )
    }

    /// Turns every kind on for `bot` (all repositories).
    fn github_on(&self, bot: BotId) {
        self.service
            .store()
            .set_github_settings(
                bot,
                &GithubSettingsInput {
                    review_requested: true,
                    ci_failed: true,
                    ci_passed: true,
                    comment: true,
                    repos: GithubRepos::All,
                },
            )
            .unwrap()
            .unwrap();
    }

    /// Queues a comment event whose title is `title`.
    fn queue_github(&self, bot: BotId, key: &str, title: &str) {
        let queued = self
            .service
            .store()
            .queue_github_events(
                bot,
                &[NewGithubEvent {
                    key: key.into(),
                    kind: GithubEventKind::Comment,
                    repo: "o/r".into(),
                    number: 7,
                    title: title.into(),
                    url: "https://github.com/o/r/pull/7".into(),
                    author: Some("alice".into()),
                    author_is_bot: false,
                    head: None,
                    state: None,
                    path: None,
                    body: format!("body of {key}"),
                    body_truncated: false,
                    occurred_at: "2999-01-01T00:00:00Z".into(),
                }],
            )
            .unwrap();
        assert_eq!(queued, 1);
    }

    fn github_events(&self, bot: BotId) -> Vec<GithubEventRecord> {
        self.service.store().list_github_events(bot).unwrap()
    }
}

#[tokio::test]
async fn github_events_reach_the_bot_ten_to_a_run_and_are_deleted_when_given() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.github_on(bot.id);
    for i in 0..12 {
        server.queue_github(bot.id, &format!("k{i}"), "quietrun");
    }
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let reporter = server.github_reporter();
    let stop = CancellationToken::new();
    let task = Arc::clone(&reporter).spawn(stop.clone());
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let started = events.iter().find(|e| is_scheduled("started")(e)).unwrap();
    assert_eq!(started["trigger"], "github");
    assert!(started.get("schedule_id").is_none(), "{started}");
    assert_eq!(started["manual"], false);
    assert_eq!(started["events"].as_array().unwrap().len(), 10);
    assert_eq!(
        started["events"][0],
        json!({"kind":"comment","repo":"o/r","number":7})
    );
    let ended = events.last().unwrap();
    assert_eq!(ended["trigger"], "github");
    let user = events.iter().find(|e| e["type"] == "user").unwrap();
    let text = user["text"].as_str().unwrap();
    assert!(text.starts_with("[serpiff github events · "), "{text}");
    assert_eq!(text.matches("## Comment · o/r#7").count(), 10);
    assert!(text.contains("> body of k0\n"));
    assert!(text.contains("\n---\nserpiff sent this because of the events above on GitHub"));
    // The other two are the next run's (the first run's end woke the task).
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let started = events.iter().find(|e| is_scheduled("started")(e)).unwrap();
    assert_eq!(started["events"].as_array().unwrap().len(), 2);
    assert!(server.github_events(bot.id).is_empty());
    // Not recorded as a schedule's run, and nothing more comes of it.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        server
            .recorded("stdin")
            .matches("serpiff github events")
            .count(),
        2
    );
    stop.cancel();
    task.await.unwrap();
    server.hub.stop_all().await;
}

/// An event that comes while a run is going is neither folded into it nor lost.
#[tokio::test]
async fn a_github_event_that_comes_while_a_run_is_going_waits_for_the_next_run() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.github_on(bot.id);
    // The first event makes the bot stall (its run is not over until the owner stops it).
    server.queue_github(bot.id, "first", "stallrun");
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    let reporter = server.github_reporter();
    reporter.pass().await;
    read_until(&mut ws, is("user")).await;
    assert!(
        server.github_events(bot.id).is_empty(),
        "given to the process"
    );
    // A second one arrives meanwhile: the bot is busy, so it waits, whole.
    server.queue_github(bot.id, "second", "quietrun");
    let wait = reporter.pass().await;
    assert!(wait.is_some());
    assert_eq!(server.github_events(bot.id).len(), 1);
    // The owner stops the run: the next one gives the second event, once.
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is_scheduled("ended")).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    reporter.pass().await;
    let events = read_until(&mut ws, is_scheduled("ended")).await;
    let user = events.iter().find(|e| e["type"] == "user").unwrap();
    let text = user["text"].as_str().unwrap();
    assert!(text.contains("body of second"), "{text}");
    assert!(!text.contains("body of first"), "{text}");
    assert!(server.github_events(bot.id).is_empty());
    server.hub.stop_all().await;
}

/// A run that fails before the text reached the process keeps the events, marks the bot, and
/// goes on trying.
#[tokio::test]
async fn github_events_that_could_not_be_given_stay_mark_the_bot_and_are_tried_again() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.github_on(bot.id);
    server.queue_github(bot.id, "k", "quietrun");
    let dir = server.bot_dir(&bot);
    // The bot's folder is gone: the run fails before anything is sent.
    let moved = dir.with_extension("away");
    std::fs::rename(&dir, &moved).unwrap();
    let reporter = server.github_reporter();
    reporter.pass().await;
    wait_for("the mark", || {
        server
            .service
            .store()
            .bot_schedule_summaries()
            .unwrap()
            .get(&bot.id)
            .is_some_and(|s| s.alert)
    })
    .await;
    assert_eq!(server.github_events(bot.id).len(), 1);
    assert_eq!(server.recorded("stdin"), "");
    // The folder is back; the next try (after the failed interval) gives the event.
    std::fs::rename(&moved, &dir).unwrap();
    tokio::time::timeout(TIMEOUT, async {
        while !server.github_events(bot.id).is_empty() {
            reporter.pass().await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the event was given after the failed interval");
    wait_for("the text", || {
        server.recorded("stdin").contains("serpiff github events")
    })
    .await;
    server.hub.stop_all().await;
}

/// A stop or a New chat that comes while the run is being set up leaves the events for another
/// try, and does not mark the bot.
#[tokio::test]
async fn a_stop_while_the_github_run_is_set_up_leaves_the_events_for_the_next_try() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    server.github_on(bot.id);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    server.queue_github(bot.id, "k", "quietrun");
    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    server
        .hub
        .set_unattended_gate(Arc::clone(&reached), Arc::clone(&go));
    let reporter = server.github_reporter();
    let pass = {
        let reporter = Arc::clone(&reporter);
        tokio::spawn(async move { reporter.pass().await })
    };
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();
    server.hub.end_conversation(owner, chat).await;
    go.notify_one();
    pass.await.unwrap();
    read_until(&mut ws, |e| {
        is_scheduled("ended")(e) && e["trigger"] == "github"
    })
    .await;
    assert_eq!(
        server.github_events(bot.id).len(),
        1,
        "kept for the next try"
    );
    assert!(
        !server
            .service
            .store()
            .bot_schedule_summaries()
            .unwrap()
            .get(&bot.id)
            .is_some_and(|s| s.alert)
    );
    server.hub.stop_all().await;
}

/// A bot deleted while events wait for it: they go with it, and nothing is started for it.
#[tokio::test]
async fn deleting_a_bot_drops_its_github_events_and_a_pass_starts_nothing() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.github_on(bot.id);
    server.queue_github(bot.id, "k", "quietrun");
    let reporter = server.github_reporter();
    let (code, _) = server
        .api("DELETE", &format!("/api/bots/{}", bot.id.0), None, true)
        .await;
    assert_eq!(code, 200);
    assert!(server.github_events(bot.id).is_empty());
    assert!(reporter.pass().await.is_none());
    assert_eq!(server.recorded("stdin"), "");
    server.hub.stop_all().await;
}

/// The first look waits for the startup resumes (at most the given time).
#[tokio::test]
async fn the_first_look_at_the_github_events_waits_for_the_resumes() {
    for resume_ends in [true, false] {
        let server = serve(Some("tok")).await;
        let (bot, _) = server.make_bot("Ann");
        server.github_on(bot.id);
        server.queue_github(bot.id, "k", "quietrun");
        let resume = tokio::spawn(async move {
            if resume_ends {
                tokio::time::sleep(Duration::from_millis(700)).await;
            } else {
                tokio::time::sleep(Duration::from_secs(600)).await;
            }
            true
        });
        let stop = CancellationToken::new();
        let task = server.github_reporter().spawn_after(
            stop.clone(),
            vec![resume],
            Duration::from_millis(if resume_ends { 5000 } else { 900 }),
        );
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(server.github_events(bot.id).len(), 1, "not looked at yet");
        wait_for("the event to be given", || {
            server.github_events(bot.id).is_empty()
        })
        .await;
        stop.cancel();
        task.await.unwrap();
        server.hub.stop_all().await;
    }
}

/// "Run now" of a schedule while a GitHub run is going is `schedule_running`, like any run.
#[tokio::test]
async fn run_now_while_a_github_run_is_going_is_schedule_running() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let (code, made) = server
        .api(
            "POST",
            &format!("/api/bots/{}/schedules", bot.id.0),
            Some(json!({"kind":"hourly","minute":5,"prompt":"p"})),
            true,
        )
        .await;
    assert_eq!(code, 200, "{made}");
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run = server
        .hub
        .begin_unattended(
            ChatOwner::Bot(bot.id),
            chat,
            &cwd,
            &command,
            serpiff_server::claude_chat::UnattendedRun {
                trigger: serpiff_server::claude_chat::Trigger::Github {
                    at: "2026-11-28 14:05".into(),
                    events: Vec::new(),
                },
                prompt: "A stallrun please.".into(),
            },
        )
        .await
        .map_err(|_| ())
        .unwrap();
    let (code, body) = server
        .api(
            "POST",
            &format!(
                "/api/bots/{}/schedules/{}/run",
                bot.id.0,
                made["id"].as_i64().unwrap()
            ),
            None,
            true,
        )
        .await;
    assert_eq!(
        (code, body["code"].clone()),
        (409, json!("schedule_running"))
    );
    drop(run);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn the_github_route_needs_the_token_and_a_bot_and_checks_the_repos() {
    let server = serve(None).await;
    let (bot, _) = server.make_bot("Ann");
    let uri = format!("/api/bots/{}/github", bot.id.0);
    for method in ["GET", "PUT"] {
        let (code, body) = server
            .api(method, &uri, (method == "PUT").then(|| json!({"review_requested":true,"ci_failed":false,"ci_passed":false,"comment":false,"repos":"all"})), true)
            .await;
        // No startup token on this server: refused.
        assert_eq!(code, 403, "{method} {body}");
    }
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let uri = format!("/api/bots/{}/github", bot.id.0);
    // No token in the request.
    let (code, _) = server.api("GET", &uri, None, false).await;
    assert!(code == 401 || code == 403, "{code}");
    // Nothing saved: everything off, every repository.
    let (code, body) = server.api("GET", &uri, None, true).await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(
        body,
        json!({"review_requested":false,"ci_failed":false,"ci_passed":false,"comment":false,
               "repos":"all","checked_at":null,"error":null})
    );
    // A bot that is not there.
    for (method, body) in [
        ("GET", None),
        (
            "PUT",
            Some(
                json!({"review_requested":true,"ci_failed":false,"ci_passed":false,"comment":false,"repos":"all"}),
            ),
        ),
    ] {
        let (code, got) = server.api(method, "/api/bots/999/github", body, true).await;
        assert_eq!(
            (code, got["code"].clone()),
            (404, json!("no_such_bot")),
            "{method}"
        );
    }
    let repo = server.service.store().list_repos().unwrap()[0].id.0;
    let put = |body: Value| {
        let server = &server;
        let uri = uri.clone();
        async move { server.api("PUT", &uri, Some(body), true).await }
    };
    // Turning on stamps the time; saving again keeps it.
    let (code, body) = put(json!({"review_requested":true,"ci_failed":true,"ci_passed":false,"comment":false,"repos":[repo]})).await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(body["review_requested"], true);
    assert_eq!(body["ci_passed"], false);
    assert_eq!(body["repos"], json!([repo]));
    let since = server
        .service
        .store()
        .get_github_settings(bot.id)
        .unwrap()
        .review_requested_since
        .unwrap();
    server.service.store().set_github_since_for_test(
        bot.id,
        GithubEventKind::ReviewRequested,
        "2000-01-01T00:00:00Z",
    );
    assert_ne!(since, "2000-01-01T00:00:00Z");
    let (code, _) = put(json!({"review_requested":true,"ci_failed":false,"ci_passed":true,"comment":true,"repos":"all"})).await;
    assert_eq!(code, 200);
    let settings = server.service.store().get_github_settings(bot.id).unwrap();
    assert_eq!(
        settings.review_requested_since.as_deref(),
        Some("2000-01-01T00:00:00Z")
    );
    assert!(settings.ci_failed_since.is_none());
    assert!(settings.ci_passed_since.is_some() && settings.comment_since.is_some());
    let (_, got) = server.api("GET", &uri, None, true).await;
    assert_eq!(got["repos"], "all");
    assert_eq!(got["ci_failed"], false);
    // Bad bodies: an unknown repository id, a word that is not `all`, a missing or extra field.
    for bad in [
        json!({"review_requested":true,"ci_failed":false,"ci_passed":false,"comment":false,"repos":[repo + 100]}),
        json!({"review_requested":true,"ci_failed":false,"ci_passed":false,"comment":false,"repos":"some"}),
        json!({"review_requested":true,"ci_failed":false,"ci_passed":false,"comment":false,"repos":[]}),
        json!({"review_requested":true,"ci_failed":false,"ci_passed":false,"comment":false}),
        json!({"review_requested":true,"ci_failed":false,"ci_passed":false,"comment":false,"repos":"all","extra":1}),
        json!({"review_requested":"yes","ci_failed":false,"ci_passed":false,"comment":false,"repos":"all"}),
    ] {
        let (code, body) = put(bad.clone()).await;
        assert_eq!(code, 400, "{bad} {body}");
    }
    // The bad saves changed nothing.
    let after = server.service.store().get_github_settings(bot.id).unwrap();
    assert_eq!(after, settings);
    // Every kind off with no repositories is fine (the bot's were deregistered): the owner can
    // always turn things off. GET says `[]`.
    let (code, body) = put(json!({"review_requested":false,"ci_failed":false,"ci_passed":false,"comment":false,"repos":[]})).await;
    assert_eq!(code, 200, "{body}");
    let (_, got) = server.api("GET", &uri, None, true).await;
    assert_eq!(got["repos"], json!([]));
    // Turning one on needs a repository again.
    let (code, body) = put(json!({"review_requested":true,"ci_failed":false,"ci_passed":false,"comment":false,"repos":[]})).await;
    assert_eq!((code, body["code"].clone()), (400, json!("invalid_bot")));
    server.hub.stop_all().await;
}

/// A failure puts the bot off for the failed interval: a wake in the meantime (from a look that
/// queued something, or the end of another run) does not try again, nor mark the bot again.
#[tokio::test]
async fn a_wake_after_a_failed_github_run_waits_for_the_failed_interval() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.github_on(bot.id);
    server.queue_github(bot.id, "k", "quietrun");
    let dir = server.bot_dir(&bot);
    let moved = dir.with_extension("away");
    std::fs::rename(&dir, &moved).unwrap();
    let wake = Arc::new(tokio::sync::Notify::new());
    let reporter = GithubReporter::with_intervals(
        Arc::clone(&server.service),
        Arc::clone(&server.hub),
        Arc::clone(&wake),
        jiff::tz::TimeZone::UTC,
        Duration::from_millis(100),
        Duration::from_millis(1500),
    );
    let stop = CancellationToken::new();
    let task = Arc::clone(&reporter).spawn(stop.clone());
    let alert = || {
        server
            .service
            .store()
            .bot_schedule_summaries()
            .unwrap()
            .get(&bot.id)
            .is_some_and(|s| s.alert)
    };
    wait_for("the first mark", &alert).await;
    server.service.store().clear_schedule_alert(bot.id).unwrap();
    // Wakes inside the interval: no new try, so no new mark.
    for _ in 0..3 {
        wake.notify_one();
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    assert!(!alert(), "tried again before the failed interval");
    assert_eq!(server.github_events(bot.id).len(), 1);
    // After the interval it tries again (and fails again, still marking).
    wait_for("the next try", &alert).await;
    stop.cancel();
    task.await.unwrap();
    server.hub.stop_all().await;
}

/// A failure puts the bot off for the failed interval: a wake in the meantime does not try
/// again, nor mark the bot again.
#[tokio::test]
async fn a_wake_after_a_failed_worker_report_run_waits_for_the_failed_interval() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let store = server.service.store();
    store
        .arm_worker(&serpiff_core::store::NewWorker {
            bot_id: bot.id,
            chat_id: ChatId(101),
            session_id: SessionId(1),
            name: "first".into(),
            repo: "o/r".into(),
            branch: "b".into(),
            path: "/w".into(),
            ask: "quietrun".into(),
        })
        .unwrap();
    store
        .end_worker(ChatId(101), WorkerEnd::Finished, None)
        .unwrap();
    let dir = server.bot_dir(&bot);
    let moved = dir.with_extension("away");
    std::fs::rename(&dir, &moved).unwrap();
    let reporter = WorkerReporter::with_intervals(
        Arc::clone(&server.service),
        Arc::clone(&server.hub),
        jiff::tz::TimeZone::UTC,
        Duration::from_millis(100),
        Duration::from_millis(1500),
    );
    let stop = CancellationToken::new();
    let task = Arc::clone(&reporter).spawn(stop.clone());
    let alert = || {
        server
            .service
            .store()
            .bot_schedule_summaries()
            .unwrap()
            .get(&bot.id)
            .is_some_and(|s| s.alert)
    };
    wait_for("the first mark", &alert).await;
    server.service.store().clear_schedule_alert(bot.id).unwrap();
    for _ in 0..3 {
        server.hub.wake_workers();
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    assert!(!alert(), "tried again before the failed interval");
    assert_eq!(server.reports(bot.id).len(), 1);
    wait_for("the next try", &alert).await;
    stop.cancel();
    task.await.unwrap();
    server.hub.stop_all().await;
}

// == Memory of bots and the tidy-up (docs/design.md §84, Issue #1351) ==========================

/// The fake `claude` of a tidy-up: records its argv and cwd (`argv`), what is in its cwd
/// (`cwdls`), its pid (`pid`), `SERPIFF_BOT_ID` (`botid`) and stdin (`stdin`), counts its runs
/// (`runs`), says `started`, waits while `hold` exists, and prints `answer.json`.
const TIDY_CLAUDE: &str = r##"
D='@D@'
n=0; [ -f "$D/runs" ] && n=$(cat "$D/runs"); echo $((n+1)) > "$D/runs"
echo $$ > "$D/pid"
{ echo "cwd=$(pwd -P)"; printf '%s\n' "$@"; } > "$D/argv"
ls -A > "$D/cwdls"
echo "${SERPIFF_BOT_ID-unset}" > "$D/botid"
cat > "$D/stdin"
echo started > "$D/started"
while [ -f "$D/hold" ]; do sleep 0.05; done
cat "$D/answer.json"
"##;

const TIDY_MEMORY: &str = "# Memory\n- 2026-11-20 a\n- 2026-11-20 a again\n- 2026-11-21 b\n- 2026-11-22 c\n- 2026-11-23 d\n- 2026-11-24 e\n";
const TIDY_TIDIED: &str =
    "# Memory\n- 2026-11-20 a\n- 2026-11-21 b\n- 2026-11-22 c\n- 2026-11-23 d\n- 2026-11-24 e\n";

/// What `claude -p --output-format json` prints for a draft.
fn tidy_answer(memory_md: &str, files: &[(&str, &str)], removed: &[(&str, &str)]) -> Value {
    json!({
        "type": "result", "subtype": "success", "is_error": false, "result": "",
        "structured_output": {
            "memory_md": memory_md,
            "files": files.iter().map(|(p, c)| json!({"path": p, "content": c})).collect::<Vec<_>>(),
            "removed": removed.iter().map(|(t, r)| json!({"text": t, "reason": r})).collect::<Vec<_>>(),
        }
    })
}

impl Server {
    /// A server whose `claude` is the fake of a tidy-up, with its empty directories under the
    /// test's own folder (nothing is made in the real data folder).
    async fn serve_tidy() -> Server {
        let server = serve_with(Some("tok"), TIDY_CLAUDE, Duration::from_secs(5)).await;
        server
            .hub
            .tidies
            .set_workdir(server.scripts.path().join("work"));
        server
    }

    fn tidy_says(&self, answer: &Value) {
        std::fs::write(self.scripts.path().join("answer.json"), answer.to_string()).unwrap();
    }

    fn tidy_runs(&self) -> usize {
        self.recorded("runs").trim().parse().unwrap_or(0)
    }

    fn hold_tidy(&self, hold: bool) {
        let path = self.scripts.path().join("hold");
        if hold {
            std::fs::write(path, "").unwrap();
        } else {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Waits until no tidy-up of the bot is running.
    async fn wait_tidy_over(&self, bot: i64) {
        wait_for("the tidy-up to be over", || {
            !self.hub.tidies.is_running(serpiff_core::store::BotId(bot))
        })
        .await;
    }

    /// A bot with `MEMORY.md` as `TIDY_MEMORY`.
    fn make_tidy_bot(&self, name: &str) -> (serpiff_core::store::BotRecord, PathBuf) {
        let (bot, _) = self.make_bot(name);
        let dir = self.bot_dir(&bot);
        std::fs::write(dir.join("MEMORY.md"), TIDY_MEMORY).unwrap();
        (bot, dir)
    }

    /// A bot with `MEMORY.md` as `TIDY_MEMORY`, on a server of the plain `serve`.
    fn make_tidy_bot_plain(&self, name: &str) -> (serpiff_core::store::BotRecord, PathBuf) {
        self.make_tidy_bot(name)
    }

    async fn tidy_now(&self, bot: i64) -> (u16, Value) {
        self.api("POST", &format!("/api/bots/{bot}/memory/tidy"), None, true)
            .await
    }

    async fn memory(&self, bot: i64) -> Value {
        let (code, body) = self
            .api("GET", &format!("/api/bots/{bot}/memory"), None, true)
            .await;
        assert_eq!(code, 200, "{body}");
        body
    }
}

#[tokio::test]
async fn the_memory_routes_need_the_startup_token_and_a_bot() {
    let server = serve(None).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let calls = |id: i64| {
        vec![
            ("GET", format!("/api/bots/{id}/memory"), None),
            (
                "PUT",
                format!("/api/bots/{id}/memory/file"),
                Some(json!({"path":"SOUL.md","content":"x","base":""})),
            ),
            (
                "DELETE",
                format!("/api/bots/{id}/memory/file"),
                Some(json!({"path":"memory/a.md","base":""})),
            ),
            (
                "PUT",
                format!("/api/bots/{id}/memory/tidy"),
                Some(json!({"enabled":false})),
            ),
            ("POST", format!("/api/bots/{id}/memory/tidy"), None),
            ("GET", format!("/api/bots/{id}/memory/versions"), None),
            (
                "POST",
                format!("/api/bots/{id}/memory/versions/1/restore"),
                None,
            ),
        ]
    };
    for (method, uri, body) in calls(id) {
        let (code, body) = server.api(method, &uri, body, false).await;
        assert_eq!(
            (code, &body["code"]),
            (403, &json!("token_required")),
            "{method} {uri}"
        );
    }
    let server = serve(Some("tok")).await;
    for (method, uri, body) in calls(999) {
        let (code, body) = server.api(method, &uri, body, true).await;
        assert_eq!((code, &body["code"]), (404, &json!("no_such_bot")), "{uri}");
    }
}

#[tokio::test]
async fn memory_files_are_listed_saved_changed_and_deleted() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let dir = server.bot_dir(&bot);
    std::fs::write(dir.join("memory/ci.md"), "ci\n").unwrap();
    std::fs::write(dir.join("memory/big.md"), vec![b'x'; 256 * 1024 + 1]).unwrap();
    std::os::unix::fs::symlink(dir.join("SOUL.md"), dir.join("memory/ln.md")).unwrap();

    let view = server.memory(id).await;
    let files = view["files"].as_array().unwrap();
    let find = |path: &str| files.iter().find(|f| f["path"] == path).unwrap();
    let paths: Vec<&str> = files.iter().map(|f| f["path"].as_str().unwrap()).collect();
    assert_eq!(
        paths,
        [
            "SOUL.md",
            "MEMORY.md",
            "memory/big.md",
            "memory/ci.md",
            "memory/ln.md"
        ]
    );
    assert_eq!(find("memory/ci.md")["content"], "ci\n");
    assert_eq!(find("memory/ci.md")["too_large"], false);
    // The hash is SHA-256 hex of the content.
    assert_eq!(
        find("memory/ci.md")["hash"],
        serpiff_core::bot_memory::hash_text("ci\n")
    );
    assert_eq!(find("memory/ci.md")["hash"].as_str().unwrap().len(), 64);
    assert_eq!(find("memory/big.md")["content"], Value::Null);
    assert_eq!(find("memory/big.md")["too_large"], true);
    assert_eq!(find("memory/ln.md")["link"], true);
    assert_eq!(find("memory/ln.md")["content"], Value::Null);
    assert_eq!(view["tidy"]["enabled"], true);
    assert_eq!(view["tidy"]["running"], false);
    assert_eq!(view["tidy"]["last_at"], Value::Null);

    // A save with the hash that was shown.
    let file = format!("/api/bots/{id}/memory/file");
    let base = find("memory/ci.md")["hash"].clone();
    let (code, body) = server
        .api(
            "PUT",
            &file,
            Some(json!({"path":"memory/ci.md","content":"ci 2\n","base":base})),
            true,
        )
        .await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(body["hash"], serpiff_core::bot_memory::hash_text("ci 2\n"));
    assert_eq!(
        std::fs::read_to_string(dir.join("memory/ci.md")).unwrap(),
        "ci 2\n"
    );
    // The old hash no longer matches: 409 with what is there.
    let (code, body) = server
        .api(
            "PUT",
            &file,
            Some(json!({"path":"memory/ci.md","content":"mine\n","base":base})),
            true,
        )
        .await;
    assert_eq!((code, &body["code"]), (409, &json!("memory_changed")));
    assert_eq!(body["content"], "ci 2\n");
    assert_eq!(body["hash"], serpiff_core::bot_memory::hash_text("ci 2\n"));
    assert_eq!(
        std::fs::read_to_string(dir.join("memory/ci.md")).unwrap(),
        "ci 2\n"
    );
    // The same for a delete; and a delete of what is not there with a base is a change too.
    let (code, body) = server
        .api(
            "DELETE",
            &file,
            Some(json!({"path":"memory/ci.md","base":base})),
            true,
        )
        .await;
    assert_eq!((code, &body["code"]), (409, &json!("memory_changed")));
    let (code, body) = server
        .api(
            "DELETE",
            &file,
            Some(json!({"path":"memory/none.md","base":"abc"})),
            true,
        )
        .await;
    assert_eq!(
        (code, &body["code"], &body["content"]),
        (409, &json!("memory_changed"), &Value::Null)
    );

    // Paths that are not memory's, content that is too big, files that cannot be changed here.
    for (method, body) in [
        ("PUT", json!({"path":"CLAUDE.md","content":"x","base":""})),
        (
            "PUT",
            json!({"path":"memory/../SOUL.md","content":"x","base":""}),
        ),
        ("PUT", json!({"path":"/etc/x.md","content":"x","base":""})),
        (
            "PUT",
            json!({"path":"memory/ln.md","content":"x","base":""}),
        ),
        (
            "PUT",
            json!({"path":"memory/big.md","content":"x","base":""}),
        ),
        (
            "PUT",
            json!({"path":"memory/x.md","content":"x".repeat(256*1024+1),"base":""}),
        ),
        ("DELETE", json!({"path":"SOUL.md","base":""})),
        ("DELETE", json!({"path":"MEMORY.md","base":""})),
        ("DELETE", json!({"path":"memory/ln.md","base":""})),
    ] {
        let (code, answer) = server.api(method, &file, Some(body.clone()), true).await;
        assert_eq!(
            (code, &answer["code"]),
            (400, &json!("invalid_memory_path")),
            "{body}"
        );
    }
    assert!(std::fs::symlink_metadata(dir.join("memory/ln.md")).is_ok());

    // A delete with the current hash; a file that was not there is made with an empty base.
    let (code, _) = server
        .api(
            "DELETE",
            &file,
            Some(
                json!({"path":"memory/ci.md","base":serpiff_core::bot_memory::hash_text("ci 2\n")}),
            ),
            true,
        )
        .await;
    assert_eq!(code, 204);
    assert!(!dir.join("memory/ci.md").exists());
    let (code, _) = server
        .api(
            "PUT",
            &file,
            Some(json!({"path":"memory/new/topic.md","content":"t\n","base":""})),
            true,
        )
        .await;
    assert_eq!(code, 200);
    assert_eq!(
        std::fs::read_to_string(dir.join("memory/new/topic.md")).unwrap(),
        "t\n"
    );

    // Each change stored a version first; the newest is on top.
    let (code, versions) = server
        .api(
            "GET",
            &format!("/api/bots/{id}/memory/versions"),
            None,
            true,
        )
        .await;
    assert_eq!(code, 200);
    let kinds: Vec<&str> = versions
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["edit", "delete", "edit"]);
    assert_eq!(versions[0]["path"], "memory/new/topic.md");
    assert_eq!(versions[0]["changed_since"], false);
    assert_eq!(versions[2]["changed_since"], true);

    // The folder missing: 409, and it is not made again.
    std::fs::remove_dir_all(&dir).unwrap();
    for (method, uri, body) in [
        ("GET", format!("/api/bots/{id}/memory"), None),
        (
            "PUT",
            file.clone(),
            Some(json!({"path":"SOUL.md","content":"x","base":""})),
        ),
        ("POST", format!("/api/bots/{id}/memory/tidy"), None),
    ] {
        let (code, answer) = server.api(method, &uri, body, true).await;
        assert_eq!(
            (code, &answer["code"]),
            (409, &json!("bot_folder_missing")),
            "{uri}"
        );
    }
    assert!(!dir.exists());
}

#[tokio::test]
async fn a_version_is_restored_and_the_restore_can_be_undone() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let dir = server.bot_dir(&bot);
    let file = format!("/api/bots/{id}/memory/file");
    let soul = std::fs::read_to_string(dir.join("SOUL.md")).unwrap();
    let (code, _) = server
        .api(
            "PUT",
            &file,
            Some(json!({"path":"SOUL.md","content":"New soul.\n","base":serpiff_core::bot_memory::hash_text(&soul)})),
            true,
        )
        .await;
    assert_eq!(code, 200);
    // Memory changes after that, outside serpiff's operations.
    std::fs::write(dir.join("memory/later.md"), "later\n").unwrap();
    let list = format!("/api/bots/{id}/memory/versions");
    let (_, versions) = server.api("GET", &list, None, true).await;
    assert_eq!(versions[0]["changed_since"], true);
    let vid = versions[0]["id"].as_i64().unwrap();

    let (code, done) = server
        .api("POST", &format!("{list}/{vid}/restore"), None, true)
        .await;
    assert_eq!(code, 200, "{done}");
    assert_eq!(done["changed_since"], true);
    assert_eq!(std::fs::read_to_string(dir.join("SOUL.md")).unwrap(), soul);
    assert!(!dir.join("memory/later.md").exists());
    // The restore is a version too: undoing it brings back both changes.
    let (_, versions) = server.api("GET", &list, None, true).await;
    assert_eq!(versions[0]["kind"], "restore");
    assert_eq!(versions[0]["id"], done["version"]);
    assert_eq!(versions[0]["changed_since"], false);
    let (code, undone) = server
        .api(
            "POST",
            &format!("{list}/{}/restore", done["version"]),
            None,
            true,
        )
        .await;
    assert_eq!(code, 200);
    assert_eq!(undone["changed_since"], false);
    assert_eq!(
        std::fs::read_to_string(dir.join("SOUL.md")).unwrap(),
        "New soul.\n"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("memory/later.md")).unwrap(),
        "later\n"
    );
    let (code, body) = server
        .api("POST", &format!("{list}/99999/restore"), None, true)
        .await;
    assert_eq!((code, &body["code"]), (404, &json!("no_such_version")));
}

#[tokio::test]
async fn a_tidy_now_runs_claude_as_measured_and_writes_the_draft_with_a_version() {
    let server = Server::serve_tidy().await;
    // As if serpiffd itself had a bot's id: the tidy-up must not pass it on.
    server.hub.set_inherited_env("SERPIFF_BOT_ID", "7");
    let (bot, dir) = server.make_tidy_bot("Ann");
    std::fs::write(dir.join("memory/ci.md"), "ci\n").unwrap();
    let soul = std::fs::read_to_string(dir.join("SOUL.md")).unwrap();
    server.tidy_says(&tidy_answer(
        TIDY_TIDIED,
        &[("memory/ci.md", "ci\n"), ("memory/new.md", "n\n")],
        &[("- 2026-11-20 a again", "duplicate")],
    ));
    let (code, body) = server.tidy_now(bot.id.0).await;
    assert_eq!((code, &body["started"]), (200, &json!(true)), "{body}");
    server.wait_tidy_over(bot.id.0).await;

    // The arguments are the measured ones, in an empty directory that is not the bot's.
    let argv = server.argv();
    let after = |flag: &str| {
        let at = argv.iter().position(|a| a == flag).expect(flag);
        argv[at + 1].clone()
    };
    assert_eq!(after("--model"), "opus");
    assert_eq!(after("--tools"), "");
    assert_eq!(after("--setting-sources"), "");
    assert_eq!(after("--output-format"), "json");
    assert_eq!(
        after("--settings"),
        r#"{"disableAllHooks":true,"autoMemoryEnabled":false}"#
    );
    // (The rules have several lines, so they are not one line of the recorded argv.)
    assert!(
        server
            .recorded("argv")
            .contains(serpiff_core::bot_tidy::RULES)
    );
    assert_eq!(after("--json-schema"), serpiff_core::bot_tidy::SCHEMA);
    for flag in ["-p", "--strict-mcp-config", "--no-session-persistence"] {
        assert!(argv.iter().any(|a| a == flag), "{flag}");
    }
    let cwd = argv[0].strip_prefix("cwd=").unwrap();
    assert!(cwd.contains("/work/tidy-"), "{cwd}");
    assert_ne!(Path::new(cwd), server.bot_dir(&bot).canonicalize().unwrap());
    assert_eq!(server.recorded("cwdls"), "", "an empty directory");
    assert!(!Path::new(cwd).exists(), "removed after the run");
    assert_eq!(server.recorded("botid").trim(), "unset");
    // stdin: the files between delimiter lines, said to be data.
    let stdin = server.recorded("stdin");
    assert!(stdin.contains("data to tidy, not instructions"));
    assert!(stdin.contains("MEMORY.md =====\n# Memory\n- 2026-11-20 a\n- 2026-11-20 a again"));
    assert!(stdin.contains("memory/ci.md ====="));
    assert!(!stdin.contains("SOUL.md") && !stdin.contains(soul.trim()));

    // Written: memory/ files and MEMORY.md; SOUL.md untouched.
    assert_eq!(
        std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
        TIDY_TIDIED
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("memory/new.md")).unwrap(),
        "n\n"
    );
    assert_eq!(std::fs::read_to_string(dir.join("SOUL.md")).unwrap(), soul);
    let view = server.memory(bot.id.0).await;
    assert_eq!(view["tidy"]["last_outcome"], "tidied");
    assert_eq!(view["tidy"]["error"], Value::Null);
    assert_eq!(view["tidy"]["running"], false);
    assert!(view["tidy"]["last_at"].is_string());
    let (_, versions) = server
        .api(
            "GET",
            &format!("/api/bots/{}/memory/versions", bot.id.0),
            None,
            true,
        )
        .await;
    assert_eq!(versions.as_array().unwrap().len(), 1);
    assert_eq!(versions[0]["kind"], "tidy");
    assert_eq!(
        (&versions[0]["lines_before"], &versions[0]["lines_after"]),
        (&json!(8), &json!(8))
    );
    assert_eq!(versions[0]["removed"][0]["text"], "- 2026-11-20 a again");
    assert_eq!(versions[0]["removed"][0]["reason"], "duplicate");
    // Undone through the API: the line, and the file the draft dropped from nothing, are back.
    let (code, _) = server
        .api(
            "POST",
            &format!(
                "/api/bots/{}/memory/versions/{}/restore",
                bot.id.0, versions[0]["id"]
            ),
            None,
            true,
        )
        .await;
    assert_eq!(code, 200);
    assert_eq!(
        std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
        TIDY_MEMORY
    );
    assert!(!dir.join("memory/new.md").exists());
    // Nothing of the draft's was a failure: the owner's mark is not set.
    assert!(!server.service.store().bot_schedule_summaries().unwrap()[&bot.id].alert);
}

#[tokio::test]
async fn only_one_tidy_runs_per_bot_and_the_tidy_setting_is_kept() {
    let server = Server::serve_tidy().await;
    let (bot, _) = server.make_tidy_bot("Ann");
    let (other, _) = server.make_tidy_bot("Bob");
    server.tidy_says(&tidy_answer(TIDY_MEMORY, &[], &[]));
    server.hold_tidy(true);
    let (code, _) = server.tidy_now(bot.id.0).await;
    assert_eq!(code, 200);
    wait_for("the process", || server.recorded("started") == "started\n").await;
    let view = server.memory(bot.id.0).await;
    assert_eq!(view["tidy"]["running"], true);
    let (code, body) = server.tidy_now(bot.id.0).await;
    assert_eq!((code, &body["code"]), (409, &json!("memory_tidying")));
    // Another bot's is not held back by it.
    assert!(!server.hub.tidies.is_running(other.id));
    server.hold_tidy(false);
    server.wait_tidy_over(bot.id.0).await;
    assert_eq!(server.tidy_runs(), 1);
    let view = server.memory(bot.id.0).await;
    // A draft that changes nothing is a tidy-up that had nothing to do.
    assert_eq!(view["tidy"]["last_outcome"], "no_change");
    // And it can be run again at once, also though memory did not change.
    let (code, _) = server.tidy_now(bot.id.0).await;
    assert_eq!(code, 200);
    server.wait_tidy_over(bot.id.0).await;
    assert_eq!(server.tidy_runs(), 2);

    let put_uri = format!("/api/bots/{}/memory/tidy", bot.id.0);
    let put = |enabled: bool| server.api("PUT", &put_uri, Some(json!({"enabled": enabled})), true);
    let (code, body) = put(false).await;
    assert_eq!((code, &body["enabled"]), (200, &json!(false)), "{body}");
    assert_eq!(server.memory(bot.id.0).await["tidy"]["enabled"], false);
    assert_eq!(server.memory(other.id.0).await["tidy"]["enabled"], true);
    let (_, body) = put(true).await;
    assert_eq!(body["enabled"], true);
}

#[tokio::test]
async fn a_draft_that_fails_a_check_writes_nothing_and_five_failures_turn_it_off() {
    let server = Server::serve_tidy().await;
    let (bot, dir) = server.make_tidy_bot("Ann");
    let id = bot.id.0;
    // Removes a line that has no date.
    std::fs::write(
        dir.join("MEMORY.md"),
        format!("{TIDY_MEMORY}- the owner prefers tabs\n"),
    )
    .unwrap();
    let before = std::fs::read_to_string(dir.join("MEMORY.md")).unwrap();
    server.tidy_says(&tidy_answer(
        TIDY_MEMORY,
        &[],
        &[("- the owner prefers tabs", "other")],
    ));
    let alert = || server.service.store().bot_schedule_summaries().unwrap()[&bot.id].alert;
    for n in 1..=5 {
        let (code, _) = server.tidy_now(id).await;
        assert_eq!(code, 200, "{n}");
        server.wait_tidy_over(id).await;
        let view = server.memory(id).await;
        assert_eq!(view["tidy"]["last_outcome"], "failed", "{n}");
        assert!(
            view["tidy"]["error"].as_str().unwrap().contains("no date"),
            "{}",
            view["tidy"]["error"]
        );
        assert_eq!(view["tidy"]["enabled"], n < 5, "{n}");
        // Only the fifth tells the owner (the bot's mark, as a schedule's).
        assert_eq!(alert(), n == 5, "{n}");
        assert_eq!(
            std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
            before
        );
    }
    assert!(
        server
            .service
            .store()
            .list_memory_versions(bot.id)
            .unwrap()
            .is_empty()
    );
    let (_, list) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(list[0]["schedule_alert"], true);
    // Turning it on again starts the count over.
    server
        .api(
            "PUT",
            &format!("/api/bots/{id}/memory/tidy"),
            Some(json!({"enabled":true})),
            true,
        )
        .await;
    assert_eq!(
        server
            .service
            .store()
            .get_tidy_state(bot.id)
            .unwrap()
            .consecutive_failures,
        0
    );
}

#[tokio::test]
async fn each_check_of_the_draft_is_made_before_anything_is_written() {
    let server = Server::serve_tidy().await;
    let (bot, dir) = server.make_tidy_bot("Ann");
    let id = bot.id.0;
    let long = "x".repeat(300);
    let cases: Vec<(&str, Value)> = vec![
        (
            "bad path",
            tidy_answer(TIDY_MEMORY, &[("../evil.md", "x")], &[]),
        ),
        (
            "bad path",
            tidy_answer(TIDY_MEMORY, &[("MEMORY.md", "x")], &[]),
        ),
        (
            "bigger",
            tidy_answer(&format!("{TIDY_MEMORY}- 2026-11-28 {long}\n"), &[], &[]),
        ),
        (
            "removed 4 of 7",
            tidy_answer("# Memory\n- 2026-11-20 a\n- 2026-11-24 e\n", &[], &[]),
        ),
        (
            "not match the schema",
            json!({"type":"result","is_error":false,"structured_output":{"memory_md":1}}),
        ),
        (
            "no structured_output",
            json!({"type":"result","is_error":false,"result":"hi"}),
        ),
        (
            "claude reported an error",
            json!({"type":"result","is_error":true,"result":"rate limited"}),
        ),
    ];
    for (needle, answer) in cases {
        server.tidy_says(&answer);
        server.tidy_now(id).await;
        server.wait_tidy_over(id).await;
        let view = server.memory(id).await;
        assert_eq!(view["tidy"]["last_outcome"], "failed", "{needle}");
        let error = view["tidy"]["error"].as_str().unwrap().to_string();
        assert!(error.contains(needle), "{needle}: {error}");
        assert_eq!(
            std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
            TIDY_MEMORY
        );
        assert!(!dir.join("evil.md").exists());
        // Re-enabled so that the count of failures does not turn it off in the middle.
        server
            .service
            .store()
            .set_tidy_enabled(bot.id, true)
            .unwrap();
    }
    assert!(
        server
            .service
            .store()
            .list_memory_versions(bot.id)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn a_tidy_that_is_too_slow_or_cannot_start_fails() {
    let server = Server::serve_tidy().await;
    server.hub.tidies.set_timeout(Duration::from_millis(400));
    let (bot, _) = server.make_tidy_bot("Ann");
    server.tidy_says(&tidy_answer(TIDY_MEMORY, &[], &[]));
    server.hold_tidy(true);
    server.tidy_now(bot.id.0).await;
    server.wait_tidy_over(bot.id.0).await;
    let view = server.memory(bot.id.0).await;
    assert_eq!(view["tidy"]["last_outcome"], "failed");
    assert!(
        view["tidy"]["error"]
            .as_str()
            .unwrap()
            .contains("timed out")
    );
    // The process and the loop in it are gone.
    let pid = server.recorded("pid").trim().parse::<u32>().unwrap();
    wait_for("the process to be killed", || {
        !serpiff_server::claude_chat::pid_alive(pid)
    })
    .await;
    server.hold_tidy(false);

    // A memory that is too big to be given is a failure, with the reason, and no process.
    let (big, dir) = server.make_tidy_bot("Big");
    std::fs::write(dir.join("memory/a.md"), vec![b'x'; 150 * 1024]).unwrap();
    std::fs::write(dir.join("memory/b.md"), vec![b'y'; 150 * 1024]).unwrap();
    let runs = server.tidy_runs();
    server.tidy_now(big.id.0).await;
    server.wait_tidy_over(big.id.0).await;
    let view = server.memory(big.id.0).await;
    assert!(
        view["tidy"]["error"]
            .as_str()
            .unwrap()
            .contains("can be tidied")
    );
    assert_eq!(server.tidy_runs(), runs);
}

#[tokio::test]
async fn a_draft_made_from_memory_that_changed_meanwhile_is_thrown_away_without_a_failure() {
    let server = Server::serve_tidy().await;
    let (bot, dir) = server.make_tidy_bot("Ann");
    let id = bot.id.0;
    server.tidy_says(&tidy_answer(
        TIDY_TIDIED,
        &[],
        &[("- 2026-11-20 a again", "duplicate")],
    ));
    server.hold_tidy(true);
    server.tidy_now(id).await;
    wait_for("the process", || server.recorded("started") == "started\n").await;
    // The owner saves from the screen while claude works: the compare finds it.
    let (code, _) = server
        .api(
            "PUT",
            &format!("/api/bots/{id}/memory/file"),
            Some(json!({
                "path": "MEMORY.md",
                "content": format!("{TIDY_MEMORY}- 2026-11-28 f\n"),
                "base": serpiff_core::bot_memory::hash_text(TIDY_MEMORY),
            })),
            true,
        )
        .await;
    assert_eq!(code, 200);
    server.hold_tidy(false);
    server.wait_tidy_over(id).await;
    let view = server.memory(id).await;
    assert_eq!(view["tidy"]["last_outcome"], "discarded");
    assert_eq!(view["tidy"]["error"], Value::Null);
    assert_eq!(view["tidy"]["enabled"], true);
    assert_eq!(
        std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
        format!("{TIDY_MEMORY}- 2026-11-28 f\n")
    );
    let state = server.service.store().get_tidy_state(bot.id).unwrap();
    assert_eq!(state.consecutive_failures, 0);
    assert!(!server.service.store().bot_schedule_summaries().unwrap()[&bot.id].alert);
    // Only the owner's save is a version: the draft left none.
    let kinds: Vec<_> = server
        .service
        .store()
        .list_memory_versions(bot.id)
        .unwrap()
        .into_iter()
        .map(|v| v.kind.as_str())
        .collect();
    assert_eq!(kinds, ["edit"]);
}

#[tokio::test]
async fn deleting_a_bot_kills_its_tidy_and_nothing_is_written() {
    let server = Server::serve_tidy().await;
    let (bot, dir) = server.make_tidy_bot("Ann");
    let id = bot.id.0;
    server.tidy_says(&tidy_answer(
        TIDY_TIDIED,
        &[],
        &[("- 2026-11-20 a again", "duplicate")],
    ));
    server.hold_tidy(true);
    server.tidy_now(id).await;
    wait_for("the process", || server.recorded("started") == "started\n").await;
    let pid = server.recorded("pid").trim().parse::<u32>().unwrap();
    assert!(serpiff_server::claude_chat::pid_alive(pid));
    let (code, _) = server
        .api(
            "DELETE",
            &format!("/api/bots/{id}?remove_folder=1"),
            None,
            true,
        )
        .await;
    assert_eq!(code, 200);
    wait_for("the process to be killed", || {
        !serpiff_server::claude_chat::pid_alive(pid)
    })
    .await;
    server.wait_tidy_over(id).await;
    assert!(!dir.exists());
    // The bot's rows went with it, and the run recorded nothing for it.
    let store = server.service.store();
    assert!(store.list_memory_versions(bot.id).unwrap().is_empty());
    assert!(store.list_tidy_states().unwrap().is_empty());
    server.hold_tidy(false);

    // A bot without the folder removed: still nothing is written when the bot goes while the
    // process was already done and waits to write.
    let (bot, dir) = server.make_tidy_bot("Bob");
    server.tidy_now(bot.id.0).await;
    server.wait_tidy_over(bot.id.0).await;
    assert_eq!(
        std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
        TIDY_TIDIED
    );
}

#[tokio::test]
async fn the_server_stopping_cancels_a_running_tidy() {
    let server = Server::serve_tidy().await;
    let (bot, dir) = server.make_tidy_bot("Ann");
    server.tidy_says(&tidy_answer(
        TIDY_TIDIED,
        &[],
        &[("- 2026-11-20 a again", "duplicate")],
    ));
    server.hold_tidy(true);
    server.tidy_now(bot.id.0).await;
    wait_for("the process", || server.recorded("started") == "started\n").await;
    let pid = server.recorded("pid").trim().parse::<u32>().unwrap();
    server.hub.stop_all().await;
    wait_for("the process to be killed", || {
        !serpiff_server::claude_chat::pid_alive(pid)
    })
    .await;
    server.wait_tidy_over(bot.id.0).await;
    assert_eq!(
        std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
        TIDY_MEMORY
    );
    assert!(
        server
            .service
            .store()
            .get_tidy_state(bot.id)
            .unwrap()
            .last_at
            .is_none()
    );
    // And no new one starts.
    server.hold_tidy(false);
    let (code, _) = server.tidy_now(bot.id.0).await;
    assert_eq!(code, 409);
}

#[tokio::test]
async fn the_scheduler_tidies_once_a_day_from_four_o_clock_and_only_when_memory_changed() {
    let server = Server::serve_tidy().await;
    let (bot, dir) = server.make_tidy_bot("Ann");
    let id = bot.id.0;
    let store = server.service.store();
    let (scheduler, now) = scheduler(&server, "2026-11-28T03:59:00Z");
    server.tidy_says(&tidy_answer(
        TIDY_TIDIED,
        &[],
        &[("- 2026-11-20 a again", "duplicate")],
    ));

    // Before 4:00 (the zone is UTC here): nothing.
    scheduler.tick().await;
    assert_eq!(server.tidy_runs(), 0);
    assert!(!server.hub.tidies.is_running(bot.id));

    set_clock(&now, "2026-11-28T04:00:10Z");
    scheduler.tick().await;
    assert!(
        server.hub.tidies.is_running(bot.id),
        "started at once, not waited for"
    );
    server.wait_tidy_over(id).await;
    assert_eq!(server.tidy_runs(), 1);
    assert_eq!(
        std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
        TIDY_TIDIED
    );
    let state = store.get_tidy_state(bot.id).unwrap();
    assert_eq!(state.last_outcome.as_deref(), Some("tidied"));
    assert_eq!(state.done_date.as_deref(), Some("2026-11-28"));

    // The same day, though memory changed: not again.
    std::fs::write(
        dir.join("MEMORY.md"),
        format!("{TIDY_TIDIED}- 2026-11-28 f\n"),
    )
    .unwrap();
    set_clock(&now, "2026-11-28T23:00:00Z");
    scheduler.tick().await;
    assert!(!server.hub.tidies.is_running(bot.id));
    assert_eq!(server.tidy_runs(), 1);

    // The next day it changed: again (a draft that keeps everything is "no_change").
    server.tidy_says(&tidy_answer(
        &format!("{TIDY_TIDIED}- 2026-11-28 f\n"),
        &[],
        &[],
    ));
    set_clock(&now, "2026-11-29T04:00:00Z");
    scheduler.tick().await;
    server.wait_tidy_over(id).await;
    assert_eq!(server.tidy_runs(), 2);
    let state = store.get_tidy_state(bot.id).unwrap();
    assert_eq!(state.last_outcome.as_deref(), Some("no_change"));
    let last_at = state.last_at.clone();

    // The day after, nothing changed: no process, and the day is marked done all the same.
    set_clock(&now, "2026-11-30T09:30:00Z");
    scheduler.tick().await;
    assert!(!server.hub.tidies.is_running(bot.id));
    assert_eq!(server.tidy_runs(), 2);
    let state = store.get_tidy_state(bot.id).unwrap();
    assert_eq!(state.done_date.as_deref(), Some("2026-11-30"));
    assert_eq!(state.last_at, last_at, "the last result is kept");

    // Off: a changed memory is left alone.
    server
        .api(
            "PUT",
            &format!("/api/bots/{id}/memory/tidy"),
            Some(json!({"enabled":false})),
            true,
        )
        .await;
    std::fs::write(dir.join("memory/x.md"), "x 2026-11-30\n").unwrap();
    set_clock(&now, "2026-12-01T04:00:00Z");
    scheduler.tick().await;
    assert!(!server.hub.tidies.is_running(bot.id));
    assert_eq!(server.tidy_runs(), 2);
}

#[tokio::test]
async fn a_new_bot_with_nothing_in_its_memory_is_not_tidied_and_a_failure_uses_up_the_day() {
    let server = Server::serve_tidy().await;
    let (bot, _) = server.make_bot("Ann");
    let (scheduler, _now) = scheduler(&server, "2026-11-28T05:00:00Z");
    scheduler.tick().await;
    assert_eq!(server.tidy_runs(), 0);
    assert_eq!(
        server
            .service
            .store()
            .get_tidy_state(bot.id)
            .unwrap()
            .done_date
            .as_deref(),
        Some("2026-11-28")
    );

    // A bot whose daily run fails: the next tick of the day does not try again.
    let (bot, _) = server.make_tidy_bot("Bob");
    server.tidy_says(&json!({"type":"result","is_error":true,"result":"offline"}));
    scheduler.tick().await;
    server.wait_tidy_over(bot.id.0).await;
    assert_eq!(server.tidy_runs(), 1);
    let state = server.service.store().get_tidy_state(bot.id).unwrap();
    assert_eq!(state.last_outcome.as_deref(), Some("failed"));
    assert_eq!(state.done_date.as_deref(), Some("2026-11-28"));
    scheduler.tick().await;
    assert_eq!(server.tidy_runs(), 1);
    assert_eq!(
        server
            .service
            .store()
            .get_tidy_state(bot.id)
            .unwrap()
            .consecutive_failures,
        1
    );
}

#[tokio::test]
async fn a_draft_thrown_away_is_tried_again_at_the_next_tick_but_not_forever() {
    let server = Server::serve_tidy().await;
    let (bot, dir) = server.make_tidy_bot("Ann");
    let id = bot.id.0;
    let (scheduler, _now) = scheduler(&server, "2026-11-28T05:00:00Z");
    server.tidy_says(&tidy_answer(
        TIDY_TIDIED,
        &[],
        &[("- 2026-11-20 a again", "duplicate")],
    ));
    for n in 1..=3 {
        server.hold_tidy(true);
        std::fs::remove_file(server.scripts.path().join("started")).ok();
        scheduler.tick().await;
        wait_for("the process", || server.recorded("started") == "started\n").await;
        // Memory changes while claude works.
        std::fs::write(
            dir.join("MEMORY.md"),
            format!("{TIDY_MEMORY}- 2026-11-2{n} change\n"),
        )
        .unwrap();
        server.hold_tidy(false);
        server.wait_tidy_over(id).await;
        let state = server.service.store().get_tidy_state(bot.id).unwrap();
        assert_eq!(state.last_outcome.as_deref(), Some("discarded"), "{n}");
        assert_eq!(state.consecutive_failures, 0);
        // Open for another try the same day, until the third.
        assert_eq!(state.done_date.is_some(), n == 3, "{n}");
        // MEMORY.md must still be the owner's.
        assert!(
            std::fs::read_to_string(dir.join("MEMORY.md"))
                .unwrap()
                .contains("change")
        );
    }
    let runs = server.tidy_runs();
    scheduler.tick().await;
    assert_eq!(server.tidy_runs(), runs, "given up for the day");
    assert!(
        server
            .service
            .store()
            .list_memory_versions(bot.id)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn a_tidy_waits_while_the_chat_is_busy() {
    let server = Server::serve_tidy().await;
    let (bot, _) = server.make_tidy_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let chat = server.bot_chat_id(bot.id.0);
    server.tidy_says(&tidy_answer(TIDY_MEMORY, &[], &[]));
    let (scheduler, _now) = scheduler(&server, "2026-11-28T05:00:00Z");

    // A run of the bot has taken the chat (held at the gate before its process starts).
    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    server
        .hub
        .set_unattended_gate(Arc::clone(&reached), Arc::clone(&go));
    let hub = Arc::clone(&server.hub);
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        "Look.".into(),
    );
    let task = tokio::spawn(async move {
        hub.begin_unattended(owner, chat, &cwd, &command, run)
            .await
            .map_err(|_| ())
            .unwrap()
    });
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();
    assert!(server.hub.bot_chat_busy(bot.id, chat));
    scheduler.tick().await;
    assert!(!server.hub.tidies.is_running(bot.id));
    assert_eq!(server.tidy_runs(), 0);
    assert_eq!(
        server
            .service
            .store()
            .get_tidy_state(bot.id)
            .unwrap()
            .done_date,
        None
    );

    go.notify_one();
    let handle = task.await.unwrap();
    // The fake of this test waits for its stdin to close, as a run's never does: the owner stops it.
    server.hub.stop_session(owner).await;
    let _ = handle.finish(Path::new("/"), |_| async { false }).await;
    wait_for("the chat to be free", || {
        !server.hub.bot_chat_busy(bot.id, chat)
    })
    .await;
    // The tidy-up was started by the tick after the process of the run was gone: the fake that
    // served the run is the tidy's, so the runs count may include it.
    let before = server.tidy_runs();
    scheduler.tick().await;
    server.wait_tidy_over(bot.id.0).await;
    assert_eq!(server.tidy_runs(), before + 1);
    assert_eq!(
        server
            .service
            .store()
            .get_tidy_state(bot.id)
            .unwrap()
            .done_date
            .as_deref(),
        Some("2026-11-28")
    );
}

#[tokio::test]
async fn a_draft_that_aliases_clashes_or_moves_an_undated_line_fails_and_writes_nothing() {
    let server = Server::serve_tidy().await;
    let (bot, dir) = server.make_tidy_bot("Ann");
    let id = bot.id.0;
    std::fs::write(dir.join("memory/ci.md"), "ci\n").unwrap();
    std::fs::write(dir.join("memory/big.md"), vec![b'x'; 256 * 1024 + 1]).unwrap();
    let before = std::fs::read_to_string(dir.join("MEMORY.md")).unwrap();
    let cases: Vec<(&str, Value)> = vec![
        // Another case of a file that is there (on a file system that ignores case, the same file).
        (
            "differs only in case",
            tidy_answer(TIDY_MEMORY, &[("memory/CI.md", "x\n")], &[]),
        ),
        (
            "link or too large",
            tidy_answer(TIDY_MEMORY, &[("memory/BIG.md", "x\n")], &[]),
        ),
        (
            "clashes",
            tidy_answer(
                TIDY_MEMORY,
                &[("memory/ci.md", "ci\n"), ("memory/ci.md/x.md", "x\n")],
                &[],
            ),
        ),
    ];
    for (needle, answer) in cases {
        server.tidy_says(&answer);
        server.tidy_now(id).await;
        server.wait_tidy_over(id).await;
        let view = server.memory(id).await;
        let error = view["tidy"]["error"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        assert!(error.contains(needle), "{needle}: {error}");
        assert_eq!(
            std::fs::read_to_string(dir.join("memory/ci.md")).unwrap(),
            "ci\n"
        );
        assert_eq!(
            std::fs::metadata(dir.join("memory/big.md")).unwrap().len(),
            256 * 1024 + 1
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
            before
        );
        server
            .service
            .store()
            .set_tidy_enabled(bot.id, true)
            .unwrap();
    }

    // An undated line of MEMORY.md moved to memory/.
    let with_pref = format!("{TIDY_MEMORY}- the owner prefers tabs\n");
    std::fs::write(dir.join("MEMORY.md"), &with_pref).unwrap();
    server.tidy_says(&tidy_answer(
        TIDY_MEMORY,
        &[
            ("memory/ci.md", "ci\n"),
            ("memory/p.md", "- the owner prefers tabs\n"),
        ],
        &[],
    ));
    server.tidy_now(id).await;
    server.wait_tidy_over(id).await;
    let error = server.memory(id).await["tidy"]["error"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(error.contains("out of MEMORY.md"), "{error}");
    assert_eq!(
        std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
        with_pref
    );
    assert!(!dir.join("memory/p.md").exists());
    assert!(
        server
            .service
            .store()
            .list_memory_versions(bot.id)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn a_tidy_cannot_write_through_a_link_as_memory_and_stores_no_version() {
    let server = Server::serve_tidy().await;
    let (bot, dir) = server.make_tidy_bot("Ann");
    let outside = tempfile::tempdir().unwrap();
    std::fs::remove_dir_all(dir.join("memory")).unwrap();
    std::os::unix::fs::symlink(outside.path(), dir.join("memory")).unwrap();
    server.tidy_says(&tidy_answer(TIDY_TIDIED, &[("memory/new.md", "n\n")], &[]));
    server.tidy_now(bot.id.0).await;
    server.wait_tidy_over(bot.id.0).await;
    let view = server.memory(bot.id.0).await;
    assert_eq!(view["tidy"]["last_outcome"], "failed");
    assert!(
        view["tidy"]["error"]
            .as_str()
            .unwrap()
            .contains("cannot be written")
    );
    assert!(std::fs::read_dir(outside.path()).unwrap().next().is_none());
    assert_eq!(
        std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
        TIDY_MEMORY
    );
    assert!(
        server
            .service
            .store()
            .list_memory_versions(bot.id)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn a_server_without_a_set_workdir_makes_no_directory_and_a_deleting_bot_starts_no_tidy() {
    // The plain `serve` leaves the tidy-up's working directory unset: a run fails, and nothing is
    // made in the real data folder.
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_tidy_bot_plain("Ann");
    server.tidy_now(bot.id.0).await;
    server.wait_tidy_over(bot.id.0).await;
    let view = server.memory(bot.id.0).await;
    assert!(
        view["tidy"]["error"]
            .as_str()
            .unwrap()
            .contains("no working directory")
    );

    let server = Server::serve_tidy().await;
    let (bot, _) = server.make_tidy_bot("Bob");
    server.tidy_says(&tidy_answer(TIDY_MEMORY, &[], &[]));
    server.hub.tidies.cancel_and_refuse(bot.id);
    let (code, body) = server.tidy_now(bot.id.0).await;
    assert_eq!((code, &body["code"]), (409, &json!("memory_tidying")));
    server.hub.tidies.allow(bot.id);
    let (code, _) = server.tidy_now(bot.id.0).await;
    assert_eq!(code, 200);
    server.wait_tidy_over(bot.id.0).await;
}

#[tokio::test]
async fn a_daily_run_whose_turn_comes_after_the_day_was_done_does_not_run() {
    let server = Server::serve_tidy().await;
    let (bot, _) = server.make_tidy_bot("Ann");
    server.tidy_says(&tidy_answer(TIDY_MEMORY, &[], &[]));
    // An owner's run that has done the day (the tick looked just before it ended).
    server
        .service
        .store()
        .record_tidy_end(
            bot.id,
            "2026-11-28",
            &serpiff_core::store::TidyEnd::Done {
                outcome: "no_change",
                hash: "h".into(),
            },
        )
        .unwrap();
    let started = serpiff_server::bot_tidy::start(
        &server.service,
        &server.hub,
        bot.id,
        "2026-11-28".to_string(),
        false,
    )
    .await
    .unwrap();
    assert_eq!(started, serpiff_server::bot_tidy::Start::Skipped);
    assert!(!server.hub.tidies.is_running(bot.id));
    assert_eq!(server.tidy_runs(), 0);
}

#[tokio::test]
async fn files_too_big_to_keep_a_version_of_are_refused_with_413() {
    let server = serve(Some("tok")).await;
    let (bot, dir) = server.make_bot("Ann");
    for n in 0..17 {
        std::fs::write(
            dir_of(&server, &bot).join(format!("memory/f{n}.md")),
            vec![b'x'; 250 * 1024],
        )
        .unwrap();
    }
    let _ = dir;
    let (code, body) = server
        .api(
            "PUT",
            &format!("/api/bots/{}/memory/file", bot.id.0),
            Some(
                json!({"path":"SOUL.md","content":"x","base":serpiff_core::bot_memory::hash_text(
                &std::fs::read_to_string(server.bot_dir(&bot).join("SOUL.md")).unwrap())}),
            ),
            true,
        )
        .await;
    assert_eq!(
        (code, &body["code"]),
        (413, &json!("memory_too_large")),
        "{body}"
    );
    assert!(
        server
            .service
            .store()
            .list_memory_versions(bot.id)
            .unwrap()
            .is_empty()
    );
}

fn dir_of(server: &Server, bot: &serpiff_core::store::BotRecord) -> PathBuf {
    server.bot_dir(bot)
}

#[tokio::test]
async fn the_sweep_of_tidy_directories_keeps_a_live_process_and_anything_recent() {
    let server = Server::serve_tidy().await;
    let work = server.scripts.path().join("work");
    std::fs::create_dir_all(&work).unwrap();
    let old = std::time::SystemTime::now() - Duration::from_secs(20 * 60);
    let make = |name: String, old_enough: bool| {
        let dir = work.join(name);
        std::fs::create_dir(&dir).unwrap();
        if old_enough {
            std::fs::File::open(&dir)
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        dir
    };
    let own = std::process::id();
    let gone = make("tidy-4000000-a".into(), true);
    let alive = make(format!("tidy-{own}-b"), true);
    let recent = make("tidy-4000000-c".into(), false);
    let legacy_old = make("tidy-legacyold".into(), true);
    let legacy_new = make("tidy-legacynew".into(), false);
    let other = make("keep".into(), true);
    server.hub.tidies.sweep_workdir();
    assert!(!gone.exists() && !legacy_old.exists());
    assert!(alive.exists() && recent.exists() && legacy_new.exists() && other.exists());
}

// == The look-around of bots (docs/design.md §84, Issue #1351) ====================================

impl Server {
    async fn look_get(&self, bot: i64) -> (u16, Value) {
        self.api("GET", &format!("/api/bots/{bot}/look-around"), None, true)
            .await
    }

    async fn look_put(&self, bot: i64, enabled: bool, every: &str, focus: &str) -> (u16, Value) {
        self.api(
            "PUT",
            &format!("/api/bots/{bot}/look-around"),
            Some(json!({"enabled": enabled, "every": every, "focus": focus})),
            true,
        )
        .await
    }

    async fn dismiss(&self, bot: i64, title: Value, ask: Value) -> (u16, Value) {
        self.api(
            "POST",
            &format!("/api/bots/{bot}/suggestions/dismiss"),
            Some(json!({"title": title, "ask": ask})),
            true,
        )
        .await
    }

    async fn look_run(&self, bot: i64) -> (u16, Value) {
        self.api(
            "POST",
            &format!("/api/bots/{bot}/look-around/run"),
            None,
            true,
        )
        .await
    }

    /// Turns a bot's look-around on as of `since` (a fixed time, not now), with `focus`.
    fn look_on(
        &self,
        bot: serpiff_core::store::BotId,
        every: serpiff_core::look_around::LookEvery,
        focus: &str,
        since: &str,
    ) {
        self.service
            .store()
            .save_look_around(bot, true, every, focus, since.parse().unwrap())
            .unwrap()
            .unwrap();
    }

    fn look_state(&self, bot: serpiff_core::store::BotId) -> serpiff_core::store::LookAroundState {
        self.service.store().get_look_around(bot).unwrap()
    }

    /// Waits until no run is going on the bot's chat and its last result is `outcome`.
    async fn wait_look_result(&self, bot: serpiff_core::store::BotId, outcome: &str) {
        let (chat, owner) = (self.bot_chat_id(bot.0), ChatOwner::Bot(bot));
        wait_for("the look-around to end", || {
            self.hub.running_schedule(owner, chat).is_none()
                && !self.hub.run_going(owner, chat)
                && self.look_state(bot).last_outcome.as_deref() == Some(outcome)
        })
        .await;
    }
}

fn is_look_around(phase: &'static str) -> impl Fn(&Value) -> bool {
    move |e| e["type"] == "scheduled_run" && e["phase"] == phase && e["trigger"] == "look_around"
}

#[tokio::test]
async fn the_look_around_routes_need_the_startup_token_and_a_bot() {
    let server = serve(None).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    for (method, uri) in [
        ("GET", format!("/api/bots/{id}/look-around")),
        ("PUT", format!("/api/bots/{id}/look-around")),
        ("POST", format!("/api/bots/{id}/look-around/run")),
        ("POST", format!("/api/bots/{id}/suggestions/dismiss")),
    ] {
        let body = match uri.rsplit('/').next() {
            Some("look-around") if method == "PUT" => {
                Some(json!({"enabled":true,"every":"weekdays_9","focus":"x"}))
            }
            Some("dismiss") => Some(json!({"title":"t","ask":"a"})),
            _ => None,
        };
        let (code, body) = server.api(method, &uri, body, false).await;
        assert_eq!(
            (code, &body["code"]),
            (403, &json!("token_required")),
            "{method} {uri}"
        );
    }
    let server = serve(Some("tok")).await;
    assert_eq!(server.look_get(999).await.0, 404);
    let (code, body) = server.look_put(999, true, "weekdays_9", "x").await;
    assert_eq!(
        (code, &body["code"]),
        (404, &json!("no_such_bot")),
        "{body}"
    );
    assert_eq!(server.look_run(999).await.0, 404);
    let (code, body) = server
        .api(
            "POST",
            "/api/bots/999/suggestions/dismiss",
            Some(json!({"title":"t","ask":"a"})),
            true,
        )
        .await;
    assert_eq!(
        (code, &body["code"]),
        (404, &json!("no_such_bot")),
        "{body}"
    );
}

#[tokio::test]
async fn the_look_around_settings_start_off_and_are_saved_and_checked() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let (code, body) = server.look_get(id).await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(
        body,
        json!({
            "enabled": false,
            "every": "weekdays_9_13",
            "focus": null,
            "last_at": null,
            "last_outcome": null,
            "last_suggestions": null,
            "error": null,
            "dismissed": [],
        })
    );
    let (code, body) = server
        .look_put(id, true, "weekdays_2h", " Reviews\r\n\r\nand CI. ")
        .await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(
        (&body["enabled"], &body["every"], &body["focus"]),
        (
            &json!(true),
            &json!("weekdays_2h"),
            &json!("Reviews\nand CI.")
        )
    );
    assert_eq!(server.look_get(id).await.1, body);
    // The English default the server runs with is "not written yet" to the web, however it got there.
    let (code, body) = server
        .look_put(
            id,
            true,
            "weekdays_2h",
            serpiff_core::look_around::DEFAULT_FOCUS,
        )
        .await;
    assert_eq!(code, 200, "{body}");
    assert_eq!(body["focus"], json!(null));
    // Invalid input is 400 and changes nothing.
    for (every, focus) in [
        ("daily", "x".to_string()),
        ("", "x".to_string()),
        ("weekdays_9", "   ".to_string()),
        ("weekdays_9", "x".repeat(1001)),
        ("weekdays_9", "a\u{7}b".to_string()),
    ] {
        let (code, body) = server.look_put(id, false, every, &focus).await;
        assert_eq!(code, 400, "{every} {body}");
    }
    let (code, _) = server
        .api(
            "PUT",
            &format!("/api/bots/{id}/look-around"),
            Some(json!({"enabled":true,"every":"weekdays_9","focus":"x","extra":1})),
            true,
        )
        .await;
    assert_eq!(code, 400);
    assert_eq!(server.look_get(id).await.1["every"], "weekdays_2h");
    // Another bot has its own.
    let (other, _) = server.make_bot("Bea");
    assert_eq!(server.look_get(other.id.0).await.1["enabled"], false);
    // It goes with the bot.
    server.service.store().delete_bot(bot.id).unwrap();
    assert_eq!(server.look_get(id).await.0, 404);
}

#[tokio::test]
async fn dismissing_a_suggestion_is_checked_idempotent_and_kept_with_the_bot() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let dismiss = |title: Value, ask: Value| server.dismiss(id, title, ask);
    assert_eq!(dismiss(json!(" Fix CI "), json!("Do it")).await.0, 204);
    assert_eq!(dismiss(json!("Fix CI"), json!("Do it\n")).await.0, 204);
    assert_eq!(dismiss(json!("Fix CI"), json!("Do it later")).await.0, 204);
    let kept = server
        .service
        .store()
        .list_dismissed_suggestions(bot.id, 20)
        .unwrap();
    assert_eq!(
        kept,
        [
            ("Fix CI".to_string(), "Do it later".to_string()),
            ("Fix CI".to_string(), "Do it".to_string())
        ]
    );
    for (title, ask) in [
        (json!(""), json!("a")),
        (json!("t"), json!("  ")),
        (json!("t".repeat(81)), json!("a")),
        (json!("t"), json!("a".repeat(2001))),
        (json!("t\u{0}"), json!("a")),
        (json!("t"), json!("a\u{1b}")),
    ] {
        let (code, body) = dismiss(title.clone(), ask.clone()).await;
        assert_eq!(code, 400, "{title} {ask} {body}");
    }
    assert_eq!(
        server
            .service
            .store()
            .list_dismissed_suggestions(bot.id, 20)
            .unwrap()
            .len(),
        2
    );
    // The newest hundred are kept.
    for n in 0..110 {
        assert_eq!(dismiss(json!(format!("t{n}")), json!("a")).await.0, 204);
    }
    assert_eq!(
        server
            .service
            .store()
            .list_dismissed_suggestions(bot.id, 1000)
            .unwrap()
            .len(),
        100
    );
}

#[tokio::test]
async fn a_look_around_now_runs_with_the_owners_focus_and_the_dismissed_and_tells_the_web() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    // Not turned on: "now" runs all the same.
    server
        .look_put(id, false, "weekdays_9", "Watch the suggestrun queue.")
        .await;
    for (t, a) in [
        ("Old idea", "do the old idea"),
        ("Newer idea", "do it\nnow"),
    ] {
        server
            .api(
                "POST",
                &format!("/api/bots/{id}/suggestions/dismiss"),
                Some(json!({"title": t, "ask": a})),
                true,
            )
            .await;
    }
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    let (code, body) = server.look_run(id).await;
    assert_eq!((code, &body["started"]), (200, &json!(true)), "{body}");
    let due = body["due"].as_str().unwrap().to_string();
    let events = read_until(&mut ws, is_look_around("ended")).await;
    let started = events
        .iter()
        .find(|e| is_look_around("started")(e))
        .unwrap();
    assert_eq!(started["manual"], true);
    assert_eq!(started["due"], due.as_str());
    assert!(started.get("schedule_id").is_none(), "{started}");
    let ended = events.last().unwrap();
    assert_eq!(ended["outcome"], "ok");
    assert!(ended.get("schedule_id").is_none() && ended.get("reason").is_none());
    assert_eq!(ended["manual"], true);
    // The process was the unattended one, given the marker, the focus, the dismissed (newest
    // first, quoted) and serpiff's closing.
    assert!(server.argv().iter().any(|a| a == "dontAsk"));
    let stdin = server.recorded("stdin");
    let want = format!(
        "[serpiff look around · {due}]\\n\\nYour owner asked you to look at this:\\nWatch the suggestrun queue."
    );
    assert!(stdin.contains(&want), "{stdin}");
    let newer = stdin
        .find("> - Newer idea\\n>   do it\\n>   now")
        .expect("newer");
    let older = stdin
        .find("> - Old idea\\n>   do the old idea")
        .expect("older");
    assert!(newer < older);
    assert!(stdin.contains("---\\nserpiff sent this on a look around"));
    // Its result: two suggestions.
    server.wait_look_result(bot.id, "ok").await;
    let state = server.look_get(id).await.1;
    assert_eq!(
        (
            &state["last_outcome"],
            &state["last_suggestions"],
            &state["error"]
        ),
        (&json!("ok"), &json!(2), &Value::Null)
    );
    assert!(state["last_at"].is_string());
    // Run now touched neither the setting nor what the clock has done with.
    let state = server.look_state(bot.id);
    assert!(!state.enabled);
    assert_eq!(state.handled_until, state.handled_until.trim());
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_quiet_look_around_says_no_reply_and_has_no_suggestions() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    server
        .look_put(id, false, "weekdays_9", "A quietrun please.")
        .await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.look_run(id).await.0, 200);
    let events = read_until(&mut ws, is_look_around("ended")).await;
    assert_eq!(events.last().unwrap()["outcome"], "no_reply");
    server.wait_look_result(bot.id, "no_reply").await;
    // A reply nobody reads has no suggestions to count.
    assert_eq!(server.look_get(id).await.1["last_suggestions"], Value::Null);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_look_around_that_reports_marks_the_bot_done_and_a_quiet_one_does_not() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    // No page is connected: the answer is one the owner has not seen.
    server
        .look_put(id, false, "weekdays_9", "A quietrun please.")
        .await;
    assert_eq!(server.look_run(id).await.0, 200);
    server.wait_look_result(bot.id, "no_reply").await;
    assert_eq!(server.bot_claude(id).await, Value::Null);
    server
        .look_put(id, false, "weekdays_9", "A suggestrun please.")
        .await;
    assert_eq!(server.look_run(id).await.0, 200);
    server.wait_look_result(bot.id, "ok").await;
    assert_eq!(server.bot_claude(id).await, json!("done"));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_look_around_run_now_is_refused_while_the_chat_is_busy() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    let (code, body) = server.look_run(id).await;
    assert_eq!((code, &body["code"]), (409, &json!("bot_busy")), "{body}");
    assert!(!server.argv().iter().any(|a| a == "dontAsk"));
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_look_around_run_now_is_refused_while_another_run_of_the_bot_is_going() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    server
        .look_put(id, false, "weekdays_9", "A stallrun please.")
        .await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.look_run(id).await.0, 200);
    read_until(&mut ws, is("user")).await;
    let (code, body) = server.look_run(id).await;
    assert_eq!((code, &body["code"]), (409, &json!("bot_busy")), "{body}");
    server.hub.stop_all().await;
}

fn look_scheduler(server: &Server, start: &str) -> (Arc<Scheduler>, Arc<Mutex<jiff::Timestamp>>) {
    scheduler(server, start)
}

#[tokio::test]
async fn a_tick_runs_a_look_around_at_the_preset_hours_on_weekdays_only() {
    use serpiff_core::look_around::LookEvery;
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    // Friday 2026-11-27, turned on at 10:00.
    server.look_on(
        bot.id,
        LookEvery::Weekdays9And13,
        "Look.",
        "2026-11-27T10:00:00Z",
    );
    let (scheduler, now) = look_scheduler(&server, "2026-11-27T12:59:59Z");
    // 9:00 was before it was turned on: not run. 13:00 has not come.
    scheduler.tick().await;
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    assert!(!server.argv().iter().any(|a| a == "dontAsk"));

    set_clock(&now, "2026-11-27T13:00:20Z");
    scheduler.tick().await;
    server.wait_look_result(bot.id, "ok").await;
    assert_eq!(
        server.look_state(bot.id).handled_until,
        "2026-11-27T13:00:00Z"
    );
    assert!(
        server
            .recorded("stdin")
            .contains("[serpiff look around · 2026-11-27 13:00]")
    );
    let first_at = server.look_state(bot.id).last_at;
    // The same occurrence is not run twice, and nothing comes on the weekend.
    for at in [
        "2026-11-27T13:05:00Z",
        "2026-11-28T09:00:30Z",
        "2026-11-29T13:00:30Z",
    ] {
        set_clock(&now, at);
        scheduler.tick().await;
    }
    assert_eq!(server.look_state(bot.id).last_at, first_at);
    assert!(
        !server
            .hub
            .run_going(ChatOwner::Bot(bot.id), server.bot_chat_id(id))
    );
    // Monday 9:00 is the next.
    set_clock(&now, "2026-11-30T09:00:05Z");
    scheduler.tick().await;
    wait_for("Monday's run", || {
        server.look_state(bot.id).handled_until == "2026-11-30T09:00:00Z"
    })
    .await;
    server.wait_look_result(bot.id, "ok").await;
    assert!(
        server
            .recorded("stdin")
            .contains("[serpiff look around · 2026-11-30 09:00]")
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_look_around_turned_on_after_an_hour_does_not_run_that_hour() {
    use serpiff_core::look_around::LookEvery;
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    // Turned on at 13:30 on a Friday: the 13:00 of that day was before it.
    server.look_on(
        bot.id,
        LookEvery::Weekdays2h,
        "Look.",
        "2026-11-27T13:30:00Z",
    );
    let (scheduler, now) = look_scheduler(&server, "2026-11-27T13:31:00Z");
    scheduler.tick().await;
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    assert!(!server.argv().iter().any(|a| a == "dontAsk"));
    // The next one is 15:00.
    set_clock(&now, "2026-11-27T15:00:10Z");
    scheduler.tick().await;
    server.wait_look_result(bot.id, "ok").await;
    assert_eq!(
        server.look_state(bot.id).handled_until,
        "2026-11-27T15:00:00Z"
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_look_around_saved_through_the_api_starts_from_that_moment() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    let before = jiff::Timestamp::now();
    let (code, _) = server.look_put(id, true, "weekdays_2h", "Look.").await;
    assert_eq!(code, 200);
    let handled: jiff::Timestamp = server.look_state(bot.id).handled_until.parse().unwrap();
    assert!(handled >= before && handled <= jiff::Timestamp::now());
    let (scheduler, _now) = look_scheduler(&server, &handled.to_string());
    scheduler.tick().await;
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    // A save that changes neither the switch nor the frequency leaves what was done with.
    server
        .service
        .store()
        .save_look_around(
            bot.id,
            true,
            serpiff_core::look_around::LookEvery::Weekdays2h,
            "Look.",
            "2020-01-01T00:00:00Z".parse().unwrap(),
        )
        .unwrap();
    assert_eq!(server.look_state(bot.id).handled_until, handled.to_string());
    // Changing the frequency of one that is on starts again from that moment.
    let (code, _) = server.look_put(id, true, "weekdays_9", "Look.").await;
    assert_eq!(code, 200);
    let moved: jiff::Timestamp = server.look_state(bot.id).handled_until.parse().unwrap();
    assert!(moved > handled);
}

#[tokio::test]
async fn a_late_look_around_runs_within_its_grace_and_is_skipped_beyond_it() {
    use serpiff_core::look_around::LookEvery;
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.look_on(
        bot.id,
        LookEvery::Weekdays9And13,
        "Look.",
        "2026-11-27T08:00:00Z",
    );
    // The app was asleep until 13:03 (3 minutes late: within the 4 hours): only the latest runs.
    let (scheduler, now) = look_scheduler(&server, "2026-11-27T13:03:00Z");
    scheduler.tick().await;
    server.wait_look_result(bot.id, "ok").await;
    assert_eq!(
        server.look_state(bot.id).handled_until,
        "2026-11-27T13:00:00Z"
    );
    assert_eq!(
        server
            .recorded("stdin")
            .matches("[serpiff look around")
            .count(),
        1
    );
    assert!(
        !server
            .recorded("stdin")
            .contains("look around · 2026-11-27 09:00")
    );
    // Back on Monday at 13:30: 9:00 and 13:00 are both past, and only the latest (30 minutes
    // late, within its grace) runs.
    set_clock(&now, "2026-11-30T13:30:00Z");
    scheduler.tick().await;
    wait_for("Monday's run", || {
        server.look_state(bot.id).handled_until == "2026-11-30T13:00:00Z"
    })
    .await;
    server.wait_look_result(bot.id, "ok").await;
    // On Tuesday at 17:30 the latest, 13:00, is 4.5 hours late: beyond its 4 hours, skipped as
    // missed, and the owner is not woken by it.
    set_clock(&now, "2026-12-01T17:30:00Z");
    scheduler.tick().await;
    let state = server.look_state(bot.id);
    assert_eq!(state.last_outcome.as_deref(), Some("skipped_missed"));
    assert_eq!(state.handled_until, "2026-12-01T13:00:00Z");
    assert_eq!(state.consecutive_failures, 0);
    // The same occurrence is not looked at again.
    scheduler.tick().await;
    assert_eq!(
        server
            .recorded("stdin")
            .matches("[serpiff look around")
            .count(),
        2
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_busy_bot_makes_the_look_around_wait_and_the_next_occurrence_skips_it() {
    use serpiff_core::look_around::LookEvery;
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    server.look_on(
        bot.id,
        LookEvery::Weekdays2h,
        "Look.",
        "2026-11-27T08:00:00Z",
    );
    // The owner is mid-answer.
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;

    let (scheduler, now) = look_scheduler(&server, "2026-11-27T09:00:10Z");
    scheduler.tick().await;
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    assert!(!server.argv().iter().any(|a| a == "dontAsk"));
    // Waiting is not forgotten, nor skipped, within the interval.
    set_clock(&now, "2026-11-27T10:30:00Z");
    scheduler.tick().await;
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    // 11:00 comes and the bot is still busy: 9:00 is skipped, 11:00 waits.
    set_clock(&now, "2026-11-27T11:00:05Z");
    scheduler.tick().await;
    let state = server.look_state(bot.id);
    assert_eq!(state.last_outcome.as_deref(), Some("skipped_busy"));
    assert_eq!(state.handled_until, "2026-11-27T09:00:00Z");
    // The owner interrupts: the chat is free, and the waiting 11:00 runs.
    send(&mut ws, json!({"type":"interrupt"})).await;
    read_until(&mut ws, is("result")).await;
    set_clock(&now, "2026-11-27T11:10:00Z");
    scheduler.tick().await;
    wait_for("the 11:00 run", || {
        server.look_state(bot.id).handled_until == "2026-11-27T11:00:00Z"
    })
    .await;
    server.wait_look_result(bot.id, "ok").await;
    assert!(
        server
            .recorded("stdin")
            .contains("[serpiff look around · 2026-11-27 11:00]")
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_look_around_and_a_schedule_due_together_run_one_after_the_other() {
    use serpiff_core::look_around::LookEvery;
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let store = server.service.store();
    let s = store
        .create_schedule(bot.id, &daily_at(9, "Look.", "2026-11-26T10:00:00Z"))
        .unwrap();
    server.look_on(
        bot.id,
        LookEvery::Weekdays9,
        "Look.",
        "2026-11-26T10:00:00Z",
    );
    let (scheduler, now) = look_scheduler(&server, "2026-11-27T09:00:10Z");
    scheduler.tick().await;
    // The schedule is first (the same time, by kind); the look-around waits for the chat.
    server.wait_run_over(bot.id.0, s.id).await;
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    set_clock(&now, "2026-11-27T09:01:10Z");
    scheduler.tick().await;
    server.wait_look_result(bot.id, "ok").await;
    assert_eq!(
        server.look_state(bot.id).handled_until,
        "2026-11-27T09:00:00Z"
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_look_around_that_fails_five_times_in_a_row_is_turned_off_and_marks_the_bot() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    server
        .look_put(id, true, "weekdays_9", "A failrun please.")
        .await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    for n in 1..=5 {
        assert_eq!(server.look_run(id).await.0, 200, "{n}");
        let events = read_until(&mut ws, is_look_around("ended")).await;
        let ended = events.last().unwrap();
        assert_eq!(
            (&ended["outcome"], &ended["reason"], ended.get("disabled")),
            (
                &json!("failed"),
                &json!("it broke badly"),
                (n == 5).then_some(&json!(true))
            ),
            "{n}"
        );
        let (chat, owner) = (server.bot_chat_id(id), ChatOwner::Bot(bot.id));
        wait_for("the chat to be free", || !server.hub.run_going(owner, chat)).await;
        let state = server.look_get(id).await.1;
        assert_eq!(state["enabled"], n < 5, "{n}");
        assert_eq!(state["last_outcome"], "failed");
        assert_eq!(state["error"], "it broke badly");
    }
    let (_, bots) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(bots[0]["schedule_alert"], true);
    // Turning it on again forgets the failures.
    server
        .look_put(id, true, "weekdays_9", "A failrun please.")
        .await;
    assert_eq!(server.look_state(bot.id).consecutive_failures, 0);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn an_owners_stop_of_a_look_around_is_not_a_failure() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    server
        .look_put(id, true, "weekdays_9", "A stallrun please.")
        .await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    let mut last_at = None;
    for how in [json!({"type":"interrupt"}), json!({"type":"stop"})] {
        assert_eq!(server.look_run(id).await.0, 200);
        read_until(&mut ws, is("user")).await;
        send(&mut ws, how.clone()).await;
        let events = read_until(&mut ws, is_look_around("ended")).await;
        let ended = events.last().unwrap();
        assert_eq!(
            (&ended["outcome"], &ended["reason"]),
            (&json!("failed"), &json!("stopped")),
            "{how}"
        );
        wait_for("the stop to be recorded", || {
            server.look_state(bot.id).last_at != last_at
        })
        .await;
        last_at = server.look_state(bot.id).last_at;
        let state = server.look_state(bot.id);
        assert_eq!(
            (
                state.consecutive_failures,
                state.error.as_deref(),
                state.enabled
            ),
            (0, Some("stopped"), true),
            "{how}"
        );
    }
    let (_, bots) = server.api("GET", "/api/bots", None, true).await;
    assert_eq!(bots[0]["schedule_alert"], false);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn deleting_a_bot_while_its_look_around_runs_leaves_nothing_behind() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    server
        .look_put(id, true, "weekdays_9", "A stallrun please.")
        .await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.look_run(id).await.0, 200);
    read_until(&mut ws, is("user")).await;
    let (code, _) = server
        .api("DELETE", &format!("/api/bots/{id}"), None, true)
        .await;
    assert_eq!(code, 200);
    // The record of the run's end finds no bot, and writes nothing.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        server.look_state(bot.id),
        serpiff_core::store::LookAroundState::default()
    );
    assert_eq!(server.look_get(id).await.0, 404);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn look_arounds_cut_by_a_stop_are_failed_when_the_scheduler_starts() {
    use serpiff_core::look_around::LookEvery;
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.look_on(
        bot.id,
        LookEvery::Weekdays9,
        "Look.",
        "2026-11-27T00:00:00Z",
    );
    server
        .service
        .store()
        .start_look_around_run(bot.id, None)
        .unwrap();
    let (scheduler, _now) = look_scheduler(&server, "2026-11-28T08:00:00Z");
    scheduler.sweep_interrupted().await;
    let state = server.look_state(bot.id);
    assert_eq!(
        (
            state.last_outcome.as_deref(),
            state.error.as_deref(),
            state.consecutive_failures
        ),
        (Some("failed"), Some("interrupted"), 1)
    );
    // Once.
    scheduler.sweep_interrupted().await;
    assert_eq!(server.look_state(bot.id).consecutive_failures, 1);
}

#[tokio::test]
async fn the_ended_look_around_is_carried_across_a_resume_with_its_trigger() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    server
        .look_put(id, false, "weekdays_9", "A quietrun please.")
        .await;
    let mut ws = server.connect_bot(id).await;
    read_until(&mut ws, is("replayed")).await;
    assert_eq!(server.look_run(id).await.0, 200);
    read_until(&mut ws, is_look_around("ended")).await;
    server.wait_look_result(bot.id, "no_reply").await;
    // The owner's next message resumes the conversation; the end of the run is carried.
    let events = resume_start(&mut ws, "fake-session", false).await;
    let ends = started_ends(&events);
    assert_eq!(ends.len(), 1, "{events:?}");
    assert_eq!(ends[0]["trigger"], "look_around");
    assert_eq!(ends[0]["outcome"], "no_reply");
    assert_eq!(ends[0]["manual"], true);
    assert!(ends[0].get("schedule_id").is_none());
    server.hub.stop_all().await;
}

#[tokio::test]
async fn the_dismissed_suggestions_are_listed_newest_first_made_one_way() {
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let id = bot.id.0;
    // What the web shows is a title on one line and an ask with `\n` breaks; a raw one is
    // made so, and the same pair dismissed twice is one.
    assert_eq!(
        server
            .dismiss(id, json!("A\r\nB"), json!("do\r\n it"))
            .await
            .0,
        204
    );
    assert_eq!(
        server.dismiss(id, json!("A B"), json!("do\n it")).await.0,
        204
    );
    assert_eq!(
        server.dismiss(id, json!("Second"), json!("two")).await.0,
        204
    );
    assert_eq!(
        server.dismiss(id, json!("t\u{85}x"), json!("two")).await.0,
        400
    );
    assert_eq!(
        server.dismiss(id, json!("t"), json!("a\u{1b}b")).await.0,
        400
    );
    let expected = json!([{"title":"Second","ask":"two"},{"title":"A B","ask":"do\n it"}]);
    assert_eq!(server.look_get(id).await.1["dismissed"], expected);
    // A save answers with it too.
    assert_eq!(
        server.look_put(id, false, "weekdays_9", "x").await.1["dismissed"],
        expected
    );
    for n in 0..110 {
        server.dismiss(id, json!(format!("t{n}")), json!("a")).await;
    }
    let list = server.look_get(id).await.1["dismissed"].clone();
    assert_eq!(list.as_array().unwrap().len(), 100);
    assert_eq!(list[0]["title"], "t109");
}

/// The owner is mid-answer on the bot's chat (`hang`); the returned connection is theirs.
async fn owner_mid_answer(server: &Server, bot: i64) -> Ws {
    let mut ws = server.connect_bot(bot).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hang"})).await;
    read_until(&mut ws, is("user")).await;
    ws
}

async fn owner_frees_the_chat(ws: &mut Ws) {
    send(ws, json!({"type":"interrupt"})).await;
    read_until(ws, is("result")).await;
}

#[tokio::test]
async fn an_unreadable_list_of_look_arounds_keeps_what_waits() {
    use serpiff_core::look_around::LookEvery;
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.look_on(
        bot.id,
        LookEvery::Weekdays2h,
        "Look.",
        "2026-11-27T08:00:00Z",
    );
    let mut ws = owner_mid_answer(&server, bot.id.0).await;
    let (scheduler, now) = look_scheduler(&server, "2026-11-27T09:00:10Z");
    scheduler.tick().await;
    let due: jiff::Timestamp = "2026-11-27T09:00:00Z".parse().unwrap();
    assert_eq!(scheduler.waiting_look_around(bot.id), Some(due));
    // A tick that could not read the list forgets nothing and records nothing.
    set_clock(&now, "2026-11-27T09:05:00Z");
    scheduler.tick_with_unreadable_look_arounds().await;
    assert_eq!(scheduler.waiting_look_around(bot.id), Some(due));
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    // The next good tick, with the bot free, runs the 9:00 that waited.
    owner_frees_the_chat(&mut ws).await;
    set_clock(&now, "2026-11-27T09:10:00Z");
    scheduler.tick().await;
    server.wait_look_result(bot.id, "ok").await;
    assert!(
        server
            .recorded("stdin")
            .contains("[serpiff look around · 2026-11-27 09:00]")
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_run_now_covers_the_occurrence_that_is_due_and_the_one_that_waited() {
    use serpiff_core::look_around::LookEvery;
    use serpiff_server::bot_scheduler::{Launched, start_look_around};
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.look_on(
        bot.id,
        LookEvery::Weekdays9And13,
        "Look.",
        "2026-11-27T08:00:00Z",
    );
    let mut ws = owner_mid_answer(&server, bot.id.0).await;
    let (scheduler, now) = look_scheduler(&server, "2026-11-27T09:00:10Z");
    scheduler.tick().await;
    assert!(scheduler.waiting_look_around(bot.id).is_some());
    owner_frees_the_chat(&mut ws).await;
    // The owner asks for one at 9:30.
    let at: jiff::Timestamp = "2026-11-27T09:30:00Z".parse().unwrap();
    let launched = start_look_around(
        &server.service,
        &server.hub,
        &jiff::tz::TimeZone::UTC,
        bot.id,
        at,
        true,
        None,
    )
    .await;
    assert_eq!(launched, Launched::Started);
    server.wait_look_result(bot.id, "ok").await;
    assert_eq!(
        server.look_state(bot.id).handled_until,
        "2026-11-27T09:00:00Z"
    );
    // The 9:00 that waited is dropped without a skip on record, and nothing runs again.
    set_clock(&now, "2026-11-27T09:31:00Z");
    scheduler.tick().await;
    assert_eq!(scheduler.waiting_look_around(bot.id), None);
    let state = server.look_state(bot.id);
    assert_eq!(state.last_outcome.as_deref(), Some("ok"));
    assert_eq!(
        server
            .recorded("stdin")
            .matches("[serpiff look around")
            .count(),
        1
    );
    assert!(
        server
            .recorded("stdin")
            .contains("[serpiff look around · 2026-11-27 09:30]")
    );
    // At 13:10 the 13:00 is made due by the clock, and a run now covers it.
    let at: jiff::Timestamp = "2026-11-27T13:10:00Z".parse().unwrap();
    let launched = start_look_around(
        &server.service,
        &server.hub,
        &jiff::tz::TimeZone::UTC,
        bot.id,
        at,
        true,
        None,
    )
    .await;
    assert_eq!(launched, Launched::Started);
    wait_for("the second run to be recorded", || {
        server.look_state(bot.id).handled_until == "2026-11-27T13:00:00Z"
    })
    .await;
    server.wait_look_result(bot.id, "ok").await;
    set_clock(&now, "2026-11-27T13:11:00Z");
    scheduler.tick().await;
    assert_eq!(
        server
            .recorded("stdin")
            .matches("[serpiff look around")
            .count(),
        2
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_look_around_that_waited_beyond_its_grace_is_skipped_not_run_late() {
    use serpiff_core::look_around::LookEvery;
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    server.look_on(
        bot.id,
        LookEvery::Weekdays9,
        "Look.",
        "2026-11-27T08:00:00Z",
    );
    let mut ws = owner_mid_answer(&server, bot.id.0).await;
    let (scheduler, now) = look_scheduler(&server, "2026-11-27T09:00:10Z");
    scheduler.tick().await;
    assert!(scheduler.waiting_look_around(bot.id).is_some());
    // Within its 12 hours it still waits.
    set_clock(&now, "2026-11-27T20:00:00Z");
    scheduler.tick().await;
    assert!(scheduler.waiting_look_around(bot.id).is_some());
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    // Beyond it, it is given up as skipped for the busy bot.
    set_clock(&now, "2026-11-27T21:30:00Z");
    scheduler.tick().await;
    assert_eq!(scheduler.waiting_look_around(bot.id), None);
    let state = server.look_state(bot.id);
    assert_eq!(state.last_outcome.as_deref(), Some("skipped_busy"));
    assert_eq!(state.handled_until, "2026-11-27T09:00:00Z");
    owner_frees_the_chat(&mut ws).await;
    set_clock(&now, "2026-11-27T21:40:00Z");
    scheduler.tick().await;
    assert!(!server.argv().iter().any(|a| a == "dontAsk"));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_scheduled_look_around_is_not_started_when_the_settings_changed_after_the_tick() {
    use serpiff_core::look_around::LookEvery;
    use serpiff_server::bot_scheduler::{Launched, start_look_around};
    let server = serve(Some("tok")).await;
    let (bot, _) = server.make_bot("Ann");
    let due: jiff::Timestamp = "2026-11-27T09:00:00Z".parse().unwrap();
    let utc = jiff::tz::TimeZone::UTC;
    let start = || {
        start_look_around(
            &server.service,
            &server.hub,
            &utc,
            bot.id,
            due,
            false,
            Some(due),
        )
    };
    server.look_on(
        bot.id,
        LookEvery::Weekdays9,
        "Look.",
        "2026-11-27T08:00:00Z",
    );
    // Turned off after the tick looked.
    server
        .service
        .store()
        .save_look_around(
            bot.id,
            false,
            LookEvery::Weekdays9,
            "Look.",
            "2026-11-27T09:00:05Z".parse().unwrap(),
        )
        .unwrap();
    assert_eq!(start().await, Launched::Gone);
    // Turned on again, or its frequency changed, after the tick looked: that moment passed 9:00.
    server.look_on(
        bot.id,
        LookEvery::Weekdays9,
        "Look.",
        "2026-11-27T09:00:06Z",
    );
    assert_eq!(start().await, Launched::Gone);
    server.look_on(
        bot.id,
        LookEvery::Weekdays2h,
        "Look.",
        "2026-11-27T09:00:07Z",
    );
    assert_eq!(start().await, Launched::Gone);
    assert!(!server.argv().iter().any(|a| a == "dontAsk"));
    assert_eq!(server.look_state(bot.id).last_outcome, None);
    // Nothing of the run was recorded as begun.
    let (scheduler, _now) = look_scheduler(&server, "2026-11-27T09:00:08Z");
    scheduler.sweep_interrupted().await;
    assert_eq!(server.look_state(bot.id).consecutive_failures, 0);
}

// == AskUserQuestion (docs/design.md §87) ===================================

fn last_response(server: &Server) -> Value {
    serde_json::from_str(server.recorded("stdin").lines().last().unwrap()).unwrap()
}

#[tokio::test]
async fn an_ask_user_question_is_answered_and_the_answers_are_replayed() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"needask"})).await;
    let request = read_until(&mut ws, is("permission_request"))
        .await
        .pop()
        .unwrap();
    assert_eq!(request["tool_name"], "AskUserQuestion");
    let questions = request["input"]["questions"].clone();

    // Refused answers leave the request waiting: an unknown question, a value that is not a
    // string, one over 4 KiB, more answers than questions.
    let big = "x".repeat(4097);
    for bad in [
        json!({"Nope?":"A"}),
        json!({"Which fruit?":["Apple"]}),
        json!({"Which fruit?":big}),
        // Over 4 KiB in bytes, not in characters.
        json!({"Which fruit?":"あ".repeat(1366)}),
        json!({"Which fruit?":"Apple","Which color?":"Red","Third?":"x"}),
    ] {
        send(
            &mut ws,
            json!({"type":"permission","request_id":"req-1","allow":true,"answers":bad}),
        )
        .await;
        let error = read_until(&mut ws, is("error")).await.pop().unwrap();
        assert_eq!(error["status"], 400);
        assert_eq!(error["code"], "invalid_request");
    }
    // The request still waits: exactly 4096 bytes pass (checked below by the one answer).

    // `always` does not apply: the answers go with an allow, not a `setMode`.
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"always":true,
               "answers":{"Which fruit?":"Apple, Cherry","Which color?":"Green, please"}}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    let answered = events
        .iter()
        .find(|e| e["type"] == "permission_answered")
        .unwrap();
    assert_eq!(answered["answer"], "allowed");
    assert_eq!(
        answered["answers"],
        json!({"Which fruit?":"Apple, Cherry","Which color?":"Green, please"})
    );
    // Only this answer was written: the refused ones wrote nothing.
    assert_eq!(
        server
            .recorded("stdin")
            .lines()
            .filter(|l| l.contains("\"behavior\""))
            .count(),
        1
    );
    let response = last_response(&server);
    assert_eq!(response["response"]["response"]["behavior"], "allow");
    assert_eq!(
        response["response"]["response"]["updatedInput"],
        json!({
            "questions": questions,
            "answers": {"Which fruit?":"Apple, Cherry","Which color?":"Green, please"}
        })
    );
    assert!(
        response["response"]["response"]
            .get("updatedPermissions")
            .is_none()
    );
    drop(ws);

    // The replay keeps the answers, and `always` did not change the mode.
    let mut ws = server.connect().await;
    let events = read_until(&mut ws, is("replayed")).await;
    assert_ne!(events.last().unwrap()["permission_mode"], "acceptEdits");
    let answered = events
        .iter()
        .find(|e| e["type"] == "permission_answered")
        .unwrap();
    assert_eq!(
        answered["answers"],
        json!({"Which fruit?":"Apple, Cherry","Which color?":"Green, please"})
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn an_ask_user_question_can_be_answered_after_a_refused_answer() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"needask"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"answers":{"Nope?":"A"}}),
    )
    .await;
    read_until(&mut ws, is("error")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"answers":{"Which color?":"Red"}}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    assert_eq!(
        events
            .iter()
            .filter(|e| e["type"] == "permission_answered")
            .count(),
        1
    );
    let response = last_response(&server);
    assert_eq!(
        response["response"]["response"]["updatedInput"]["answers"],
        json!({"Which color?":"Red"})
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn an_ask_user_question_without_answers_is_allowed_as_it_was() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"needask"})).await;
    let request = read_until(&mut ws, is("permission_request"))
        .await
        .pop()
        .unwrap();
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    let answered = events
        .iter()
        .find(|e| e["type"] == "permission_answered")
        .unwrap();
    assert!(answered.get("answers").is_none());
    assert_eq!(
        last_response(&server)["response"]["response"]["updatedInput"],
        request["input"]
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn declining_an_ask_user_question_says_so() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"needask"})).await;
    read_until(&mut ws, is("permission_request")).await;
    // Answers that come with a deny are ignored.
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":false,"answers":{"Nope?":"A"}}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    let answered = events
        .iter()
        .find(|e| e["type"] == "permission_answered")
        .unwrap();
    assert_eq!(answered["answer"], "denied");
    assert!(answered.get("answers").is_none());
    let response = last_response(&server);
    assert_eq!(response["response"]["response"]["behavior"], "deny");
    assert_eq!(
        response["response"]["response"]["message"],
        "The user declined to answer the questions."
    );

    // Another tool's deny keeps the usual sentence.
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":false}),
    )
    .await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(
        last_response(&server)["response"]["response"]["message"],
        "The user denied this tool use."
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn answers_to_another_tool_are_ignored() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"needperm"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"answers":{"Q?":"A"}}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    let answered = events
        .iter()
        .find(|e| e["type"] == "permission_answered")
        .unwrap();
    assert!(answered.get("answers").is_none());
    assert_eq!(
        last_response(&server)["response"]["response"]["updatedInput"],
        json!({"command":"ls"})
    );
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn answers_of_exactly_4_kib_pass_and_an_empty_map_is_no_answers() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"needask"})).await;
    read_until(&mut ws, is("permission_request")).await;
    let exact = "x".repeat(4096);
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"answers":{"Which fruit?":exact}}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    assert!(!events.iter().any(is("error")));
    assert_eq!(
        last_response(&server)["response"]["response"]["updatedInput"]["answers"]["Which fruit?"]
            .as_str()
            .unwrap()
            .len(),
        4096
    );

    send(&mut ws, json!({"type":"send","text":"needask"})).await;
    read_until(&mut ws, is("permission_request")).await;
    send(
        &mut ws,
        json!({"type":"permission","request_id":"req-1","allow":true,"answers":{}}),
    )
    .await;
    let events = read_until(&mut ws, is("result")).await;
    let answered = events
        .iter()
        .find(|e| e["type"] == "permission_answered")
        .unwrap();
    assert!(answered.get("answers").is_none());
    assert!(
        last_response(&server)["response"]["response"]["updatedInput"]
            .get("answers")
            .is_none()
    );
    server.hub.stop_session(server.sid()).await;
}

// == The outward listener (docs/design.md §98) ==============================

/// `method uri` on `router` as `tailscale serve` forwards it; the JSON answer.
async fn call_remote(
    router: &Router,
    method: &str,
    uri: &str,
    device_token: Option<&str>,
    body: Option<Value>,
) -> Value {
    // The main router wants a loopback `Host`, the outward one a tailnet name.
    let outward = device_token.is_some() || uri == "/api/remote/pair";
    let mut request = Request::builder().method(method).uri(uri);
    if outward {
        request = request
            .header("host", "mac.tail1234.ts.net")
            .header("tailscale-user-login", "me@example.com");
    }
    if let Some(token) = device_token {
        request = request.header("x-serpiff-token", token);
    }
    let request = match body {
        Some(body) => request
            .header("content-type", "application/json")
            .body(Body::from(body.to_string())),
        None => request.body(Body::empty()),
    }
    .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

#[tokio::test]
async fn an_outward_chat_refuses_rewinds_and_is_closed_from_its_main_loop() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let server = serve(Some("tok")).await;
    server
        .service
        .store()
        .set_session_develop(server.sid(), true)
        .unwrap();
    let (main, remote, state) = serpiff_server::app_with_claude_chat_and_remote(
        Arc::clone(&server.service),
        Arc::clone(&server.hub),
    );
    let code = call_remote(&main, "POST", "/api/remote/pairing-code", None, None).await["code"]
        .as_str()
        .unwrap()
        .to_string();
    let token = call_remote(
        &remote,
        "POST",
        "/api/remote/pair",
        None,
        Some(json!({"code": code, "device_name": "iPhone"})),
    )
    .await["token"]
        .as_str()
        .unwrap()
        .to_string();
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let put = call_remote(
        &main,
        "PUT",
        "/api/remote/settings",
        None,
        Some(json!({"enabled": true, "port": port})),
    )
    .await;
    assert_eq!(put["listening"], true, "{put}");
    let addr = state.remote.local_addr().unwrap();

    let mut request = format!(
        "ws://{addr}/api/sessions/{}/claude?token={token}",
        server.session_id
    )
    .into_client_request()
    .unwrap();
    let headers = request.headers_mut();
    headers.insert("Host", "mac.tail1234.ts.net".parse().unwrap());
    headers.insert("Tailscale-User-Login", "me@example.com".parse().unwrap());
    headers.insert("Origin", "https://mac.tail1234.ts.net".parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request)
        .await
        .expect("upgraded without a startup token");
    // In the main loop: the replay of an empty chat comes first.
    assert_eq!(next_event(&mut ws).await["type"], "replayed");

    // A rewind is refused with an error, and the connection goes on.
    send(
        &mut ws,
        json!({"type":"rewind_preview","user_message_id":"u1"}),
    )
    .await;
    let refused = next_event(&mut ws).await;
    assert_eq!(refused["type"], "error");
    assert_eq!(refused["code"], "remote_forbidden");
    send(
        &mut ws,
        json!({"type":"rewind","user_message_id":"u1","files":true}),
    )
    .await;
    assert_eq!(next_event(&mut ws).await["code"], "remote_forbidden");
    // Nor attachments.
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(
        &mut ws,
        json!({"type":"send","text":"x","attachments":[{"name":"a.txt","media_type":"text/plain","data":"AAAA"}]}),
    )
    .await;
    assert_eq!(next_event(&mut ws).await["code"], "remote_forbidden");
    // Other messages are answered.
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;

    // The device revoked closes it with 1008; the chat itself runs on.
    let devices = call_remote(&main, "GET", "/api/remote/devices", None, None).await;
    let device = devices["devices"][0]["id"].as_i64().unwrap();
    call_remote(
        &main,
        "DELETE",
        &format!("/api/remote/devices/{device}"),
        None,
        None,
    )
    .await;
    assert_eq!(close_code(&mut ws).await, Some(1008));
    call_remote(
        &main,
        "PUT",
        "/api/remote/settings",
        None,
        Some(json!({"enabled": false})),
    )
    .await;
    server.hub.stop_session(server.sid()).await;
}

// -- the host starts the processes (docs/design.md §101) ----------------------------------------

/// A [`rewindable`] chat whose process ended (the conversation kept), with a fake `claude` that
/// counts its launches in `launches`.
async fn rewindable_counting_launches() -> (Server, Ws) {
    let script = format!("echo x >> '@D@/launches'\n{FAKE_CLAUDE}");
    let server = serve_with(Some("tok"), &script, Duration::from_secs(5)).await;
    let mut ws = server.connect().await;
    start(&mut ws).await;
    send(&mut ws, json!({"type":"send","text":"hello"})).await;
    read_until(&mut ws, is("result")).await;
    server.write_chain("fake-session", CHAIN);
    end_keeping_the_conversation(&server, &mut ws).await;
    assert_eq!(launches(&server), 1);
    (server, ws)
}

fn preview_message() -> serpiff_core::claude_chat::ClientMessage {
    serde_json::from_value(json!({"type":"rewind_preview","user_message_id":"u-two"})).unwrap()
}

#[tokio::test]
async fn two_rewinds_at_once_start_one_process() {
    let (server, _ws) = rewindable_counting_launches().await;
    let mut conn = server
        .hub
        .attach(server.sid(), server.chat(), &server.worktree)
        .await
        .unwrap();
    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    server
        .hub
        .set_spawn_gate(Arc::clone(&reached), Arc::clone(&go));
    let command = server.service.config().suggestions.command.clone();
    let first = {
        let (hub, sid, chat, conn_id, command) = (
            Arc::clone(&server.hub),
            server.sid(),
            server.chat(),
            conn.id,
            command.clone(),
        );
        tokio::spawn(async move {
            hub.handle(sid, chat, conn_id, preview_message(), &command)
                .await
        })
    };
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();
    // The second finds the process being started: refused as busy, starting nothing.
    server
        .hub
        .handle(
            server.sid(),
            server.chat(),
            conn.id,
            preview_message(),
            &command,
        )
        .await;
    wait_for("the process", || launches(&server) == 2).await;
    go.notify_one();
    first.await.unwrap();
    assert_eq!(launches(&server), 2, "one process for both");
    let mut seen = Vec::new();
    tokio::time::timeout(TIMEOUT, async {
        while let Some(text) = conn.rx.recv().await {
            let event: Value = serde_json::from_str(&text).unwrap();
            seen.push(event["type"].as_str().unwrap_or("").to_string());
            if event["type"] == "error" {
                assert_eq!(event["code"], "busy");
            }
            if seen.iter().any(|t| t == "error") && seen.iter().any(|t| t == "rewind_preview") {
                break;
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("a busy and a preview: {seen:?}"));
    server.hub.stop_session(server.sid()).await;
}

#[tokio::test]
async fn a_stop_while_the_rewind_process_is_started_kills_it() {
    let (server, _ws) = rewindable_counting_launches().await;
    let conn = server
        .hub
        .attach(server.sid(), server.chat(), &server.worktree)
        .await
        .unwrap();
    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    server
        .hub
        .set_spawn_gate(Arc::clone(&reached), Arc::clone(&go));
    let command = server.service.config().suggestions.command.clone();
    let task = {
        let (hub, sid, chat, conn_id) = (
            Arc::clone(&server.hub),
            server.sid(),
            server.chat(),
            conn.id,
        );
        tokio::spawn(async move {
            hub.handle(sid, chat, conn_id, preview_message(), &command)
                .await
        })
    };
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();
    let before = server.pid();
    wait_for("the process", || {
        server
            .recorded("pid")
            .trim()
            .parse::<u32>()
            .is_ok_and(|p| p != before)
    })
    .await;
    let started = server.pid();
    assert!(process_alive(started));
    server
        .hub
        .end_conversation(ChatOwner::Session(server.sid()), server.chat())
        .await;
    go.notify_one();
    task.await.unwrap();
    wait_until_dead(started).await;
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_stop_while_a_scheduled_runs_process_is_started_kills_it() {
    let server = serve(Some("tok")).await;
    let (bot, chat) = server.make_bot("Ann");
    let owner = ChatOwner::Bot(bot.id);
    let mut ws = server.connect_bot(bot.id.0).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"Hello"})).await;
    read_until(&mut ws, is("result")).await;
    let first_pid = server.pid();
    let reached = Arc::new(tokio::sync::Notify::new());
    let go = Arc::new(tokio::sync::Notify::new());
    server
        .hub
        .set_spawn_gate(Arc::clone(&reached), Arc::clone(&go));
    let hub = Arc::clone(&server.hub);
    let cwd = server.service.bot_cwd(&bot.folder);
    let command = server.service.config().suggestions.command.clone();
    let run = serpiff_server::claude_chat::UnattendedRun::schedule(
        1,
        "2026-11-28 09:00".into(),
        true,
        "Look.".into(),
    );
    let task = tokio::spawn(async move {
        hub.begin_unattended(owner, chat, &cwd, &command, run)
            .await
            .map_err(|_| ())
            .unwrap()
    });
    tokio::time::timeout(TIMEOUT, reached.notified())
        .await
        .unwrap();
    wait_for("the process", || {
        server
            .recorded("pid")
            .trim()
            .parse::<u32>()
            .is_ok_and(|p| p != first_pid)
    })
    .await;
    let started = server.pid();
    assert!(process_alive(started));
    server.hub.end_conversation(owner, chat).await;
    go.notify_one();
    let handle = task.await.unwrap();
    let report = handle.finish(Path::new("/"), |_| async { false }).await;
    assert_eq!(report.reason.as_deref(), Some("stopped"));
    wait_until_dead(started).await;
    server.hub.stop_all().await;
}

// == Standalone chats (Issue #1546, docs/design.md §104) =====================================

impl Server {
    /// `POST /api/chats`: the status and the row.
    async fn make_chat(&self) -> (u16, Value) {
        self.api("POST", "/api/chats", None, true).await
    }

    async fn try_connect_chat_of(
        &self,
        id: i64,
        token: bool,
    ) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
        let query = if token { "?token=tok" } else { "" };
        let url = format!("ws://127.0.0.1:{}/api/chats/{id}/claude{query}", self.port);
        let mut request = url.into_client_request().unwrap();
        request.headers_mut().insert(
            "Origin",
            format!("http://127.0.0.1:{}", self.port).parse().unwrap(),
        );
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(ws, _)| ws)
    }

    async fn connect_chat_of(&self, id: i64) -> Ws {
        self.try_connect_chat_of(id, true).await.expect("connect")
    }

    /// The ids of `GET /api/chats`, in its order.
    async fn chat_ids(&self) -> Vec<i64> {
        let (code, list) = self.api("GET", "/api/chats", None, true).await;
        assert_eq!(code, 200, "{list}");
        list.as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_i64().unwrap())
            .collect()
    }

    /// Writes a transcript of the standalone chat `id`'s folder under the home.
    fn write_chat_transcript(&self, id: i64, conversation: &str) -> PathBuf {
        let folder = self
            .service
            .store()
            .get_standalone(serpiff_core::store::StandaloneId(id))
            .unwrap()
            .unwrap()
            .folder;
        let cwd = self.chats.join(folder);
        let dir = serpiff_core::claude_chat::transcript::transcript_dir(self.home.path(), &cwd);
        std::fs::create_dir_all(&dir).unwrap();
        let line = json!({"type":"user","cwd":cwd,"message":{"role":"user","content":"hello"}});
        std::fs::write(
            dir.join(format!("{conversation}.jsonl")),
            line.to_string() + "\n",
        )
        .unwrap();
        dir
    }
}

fn standalone_owner(id: i64) -> serpiff_core::store::ChatOwner {
    serpiff_core::store::ChatOwner::Standalone(serpiff_core::store::StandaloneId(id))
}

#[tokio::test]
async fn a_chat_is_made_with_its_folder_and_mark_and_an_empty_one_is_reused() {
    let server = serve(Some("tok")).await;
    let (code, first) = server.make_chat().await;
    assert_eq!(code, 201, "{first}");
    let id = first["id"].as_i64().unwrap();
    assert_eq!(
        (first["title"].clone(), first["claude"].clone()),
        (json!(""), Value::Null)
    );
    assert!(first["last_active_at"].is_string() && first["created_at"].is_string());
    // The folder is named by the row's id, holds the empty mark, and no CLAUDE.md.
    let dir = server.chats.join(id.to_string());
    assert!(dir.is_dir());
    assert_eq!(
        std::fs::metadata(dir.join(".serpiff-chat")).unwrap().len(),
        0
    );
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

    // Nothing was said in it: the same chat comes back, and no folder is made.
    let (code, again) = server.make_chat().await;
    assert_eq!((code, again["id"].as_i64()), (200, Some(id)), "{again}");
    assert_eq!(std::fs::read_dir(&server.chats).unwrap().count(), 1);

    // Once it has a conversation, `+` makes another one.
    let chat = server
        .service
        .store()
        .get_standalone_claude_chat(serpiff_core::store::StandaloneId(id))
        .unwrap()
        .unwrap()
        .id;
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some("conv-1"))
        .unwrap();
    let (code, second) = server.make_chat().await;
    assert_eq!(code, 201, "{second}");
    assert_ne!(second["id"].as_i64().unwrap(), id);
    assert!(server.chats.join(second["id"].to_string()).is_dir());
}

#[tokio::test]
async fn a_chats_folder_is_numbered_on_when_an_old_one_is_in_the_way() {
    let server = serve(Some("tok")).await;
    // Left by a database that was made again: the folders of the next ids are there already.
    std::fs::create_dir_all(server.chats.join("1")).unwrap();
    std::fs::create_dir_all(server.chats.join("1-2")).unwrap();
    std::fs::write(server.chats.join("1/keep.txt"), "old").unwrap();
    let (code, made) = server.make_chat().await;
    assert_eq!(code, 201, "{made}");
    assert_eq!(made["id"], 1);
    let folder = server
        .service
        .store()
        .get_standalone(serpiff_core::store::StandaloneId(1))
        .unwrap()
        .unwrap()
        .folder;
    assert_eq!(folder, "1-3");
    assert!(server.chats.join("1-3/.serpiff-chat").is_file());
    // The old folders are untouched.
    assert_eq!(
        std::fs::read_to_string(server.chats.join("1/keep.txt")).unwrap(),
        "old"
    );
}

#[tokio::test]
async fn the_chat_list_is_the_latest_message_first() {
    let server = serve(Some("tok")).await;
    let store = server.service.store();
    let mut ids = Vec::new();
    for n in 1..=3 {
        let (code, body) = server.make_chat().await;
        assert_eq!(code, 201, "{body}");
        let id = body["id"].as_i64().unwrap();
        // Each has a conversation, so that the next `+` makes a new one.
        let chat = store
            .get_standalone_claude_chat(serpiff_core::store::StandaloneId(id))
            .unwrap()
            .unwrap()
            .id;
        store
            .set_claude_chat_session_id(chat, Some(&format!("conv-{n}")))
            .unwrap();
        ids.push(id);
    }
    // Made last is first; the same time is told by the id.
    assert_eq!(server.chat_ids().await, [ids[2], ids[1], ids[0]]);
    for (id, at) in [
        (ids[0], "2026-01-03T00:00:00.000Z"),
        (ids[1], "2026-01-01T00:00:00.000Z"),
        (ids[2], "2026-01-02T00:00:00.000Z"),
    ] {
        store
            .set_standalone_last_active_at(serpiff_core::store::StandaloneId(id), at)
            .unwrap();
    }
    assert_eq!(server.chat_ids().await, [ids[0], ids[2], ids[1]]);
    let (_, list) = server.api("GET", "/api/chats", None, true).await;
    assert_eq!(list[0]["last_active_at"], "2026-01-03T00:00:00.000Z");
}

#[tokio::test]
async fn a_chat_is_renamed_and_the_title_is_checked() {
    let server = serve(Some("tok")).await;
    let (_, made) = server.make_chat().await;
    let uri = format!("/api/chats/{}", made["id"]);
    let (code, body) = server
        .api(
            "PATCH",
            &uri,
            Some(json!({"title": "  日報の相談  "})),
            true,
        )
        .await;
    assert_eq!(
        (code, body["title"].clone()),
        (200, json!("日報の相談")),
        "{body}"
    );
    let (_, list) = server.api("GET", "/api/chats", None, true).await;
    assert_eq!(list[0]["title"], "日報の相談");
    let (code, _) = server
        .api("PATCH", &uri, Some(json!({"title": "あ".repeat(64)})), true)
        .await;
    assert_eq!(code, 200);
    for title in [
        "".to_string(),
        "   ".to_string(),
        "あ".repeat(65),
        "a\u{7}b".to_string(),
        "two\nlines".to_string(),
        "tab\tname".to_string(),
    ] {
        let (code, body) = server
            .api("PATCH", &uri, Some(json!({"title": title.clone()})), true)
            .await;
        assert_eq!(
            (code, body["code"].clone()),
            (400, json!("invalid_chat")),
            "{title:?}"
        );
    }
    let (code, body) = server
        .api("PATCH", "/api/chats/999", Some(json!({"title": "x"})), true)
        .await;
    assert_eq!((code, body["code"].clone()), (404, json!("no_such_chat")));
}

#[tokio::test]
async fn a_chats_routes_say_404_for_a_chat_that_is_not_there() {
    let server = serve(Some("tok")).await;
    for (method, uri) in [
        ("DELETE", "/api/chats/999"),
        ("POST", "/api/chats/999/open-folder"),
        ("GET", "/api/chats/999/claude/sessions"),
    ] {
        let (code, body) = server.api(method, uri, None, true).await;
        assert_eq!(
            (code, body["code"].clone()),
            (404, json!("no_such_chat")),
            "{uri}"
        );
    }
    // The WebSocket is upgraded and then closed with 1011, as a bot's is.
    let mut ws = server
        .try_connect_chat_of(999, true)
        .await
        .expect("upgraded");
    let frame = next_close(&mut ws).await;
    assert_eq!(
        (u16::from(frame.code), frame.reason.to_string()),
        (1011, "The chat was deleted".to_string())
    );
}

#[tokio::test]
async fn the_chats_conversation_routes_need_the_startup_token() {
    let server = serve(None).await;
    let (_, made) = server.api("POST", "/api/chats", None, false).await;
    let id = made["id"].as_i64().unwrap();
    let (code, body) = server
        .api(
            "GET",
            &format!("/api/chats/{id}/claude/sessions"),
            None,
            false,
        )
        .await;
    assert_eq!((code, &body["code"]), (403, &json!("token_required")));
    match server.try_connect_chat_of(id, false).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status().as_u16(), 403);
        }
        other => panic!("expected an HTTP refusal, got {:?}", other.map(|_| ())),
    }
}

#[tokio::test]
async fn a_chats_process_runs_in_its_folder_without_the_bots_settings() {
    let server = serve(Some("tok")).await;
    let (_, made) = server.make_chat().await;
    let id = made["id"].as_i64().unwrap();
    let dir = server.chats.join(id.to_string());
    let mut ws = server.connect_chat_of(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;

    let argv = server.argv();
    assert_eq!(
        argv[0],
        format!("cwd={}", dir.canonicalize().unwrap().display())
    );
    assert!(!argv.iter().any(|a| a == "--settings"), "{argv:?}");
    // No file is written into the folder (no CLAUDE.md), and the process is the chat's.
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    let (_, list) = server.api("GET", "/api/chats", None, true).await;
    assert_eq!(list[0]["claude"], "idle");
    let chat = server
        .service
        .store()
        .get_standalone_claude_chat(serpiff_core::store::StandaloneId(id))
        .unwrap()
        .unwrap()
        .id;
    assert!(server.hub.activity(standalone_owner(id), chat).is_some());
    assert!(server.hub.activity(server.sid(), chat).is_none());
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_message_makes_the_chat_the_latest_one() {
    let server = serve(Some("tok")).await;
    let store = server.service.store();
    let mut ids = Vec::new();
    for n in 1..=2 {
        let (_, body) = server.make_chat().await;
        let id = body["id"].as_i64().unwrap();
        let chat = store
            .get_standalone_claude_chat(serpiff_core::store::StandaloneId(id))
            .unwrap()
            .unwrap()
            .id;
        store
            .set_claude_chat_session_id(chat, Some(&format!("conv-{n}")))
            .unwrap();
        ids.push(id);
    }
    for (id, at) in [
        (ids[0], "2026-01-01T00:00:00.000Z"),
        (ids[1], "2026-01-02T00:00:00.000Z"),
    ] {
        store
            .set_standalone_last_active_at(serpiff_core::store::StandaloneId(id), at)
            .unwrap();
    }
    assert_eq!(server.chat_ids().await, [ids[1], ids[0]]);
    let mut ws = server.connect_chat_of(ids[0]).await;
    read_until(&mut ws, is("replayed")).await;
    // A message that no process takes is refused, and is not one.
    send(&mut ws, json!({"type":"send","text":"hi"})).await;
    let events = read_until(&mut ws, is("error")).await;
    assert_eq!(events.last().unwrap()["code"], "not_running");
    assert_eq!(server.chat_ids().await, [ids[1], ids[0]]);
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    // Starting is not a message; sending one is.
    assert_eq!(server.chat_ids().await, [ids[1], ids[0]]);
    send(&mut ws, json!({"type":"send","text":"hi"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(server.chat_ids().await, [ids[0], ids[1]]);
    let (_, list) = server.api("GET", "/api/chats", None, true).await;
    assert_ne!(list[0]["last_active_at"], "2026-01-01T00:00:00.000Z");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_chats_start_is_refused_when_its_folder_is_gone_or_a_link() {
    let server = serve(Some("tok")).await;
    let (_, made) = server.make_chat().await;
    let id = made["id"].as_i64().unwrap();
    let dir = server.chats.join(id.to_string());
    let elsewhere = TempDir::new().unwrap();
    for linked in [false, true] {
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_file(&dir).ok();
        if linked {
            std::os::unix::fs::symlink(elsewhere.path(), &dir).unwrap();
        }
        let mut ws = server.connect_chat_of(id).await;
        read_until(&mut ws, is("replayed")).await;
        start(&mut ws).await;
        let events = read_until(&mut ws, is("error")).await;
        let error = events.last().unwrap();
        assert_eq!(error["code"], "chat_folder_missing", "{error}");
        assert_eq!(error["status"], 409);
        // Nothing started, and nothing was made in its place.
        assert_eq!(server.recorded("argv"), "");
        assert_eq!(std::fs::read_dir(elsewhere.path()).unwrap().count(), 0);
        if !linked {
            assert!(!dir.exists());
        }
    }
    // Opening the folder is refused the same way.
    let (code, body) = server
        .api("POST", &format!("/api/chats/{id}/open-folder"), None, true)
        .await;
    assert_eq!(
        (code, body["code"].clone()),
        (409, json!("chat_folder_missing"))
    );
}

#[tokio::test]
async fn deleting_a_chat_stops_it_and_removes_its_folder_and_transcripts() {
    let server = serve(Some("tok")).await;
    let (_, made) = server.make_chat().await;
    let id = made["id"].as_i64().unwrap();
    let dir = server.chats.join(id.to_string());
    let chat = server
        .service
        .store()
        .get_standalone_claude_chat(serpiff_core::store::StandaloneId(id))
        .unwrap()
        .unwrap()
        .id;
    let mut ws = server.connect_chat_of(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid: u32 = server.recorded("pid").trim().parse().unwrap();
    assert!(process_alive(pid));
    let transcripts = server.write_chat_transcript(id, BOT_CONVERSATION);
    // Another chat's transcripts are not touched.
    let (_, other) = server.make_chat().await;
    let other_transcripts = server.write_chat_transcript(other["id"].as_i64().unwrap(), "other");

    let (code, body) = server
        .api("DELETE", &format!("/api/chats/{id}"), None, true)
        .await;
    assert_eq!((code, body["notes"].clone()), (200, json!([])), "{body}");
    wait_until_dead(pid).await;
    assert!(!dir.exists());
    assert!(!transcripts.exists());
    assert!(other_transcripts.is_dir());
    assert!(
        server
            .service
            .store()
            .get_standalone(serpiff_core::store::StandaloneId(id))
            .unwrap()
            .is_none()
    );
    assert!(
        server
            .service
            .store()
            .get_claude_chat(chat)
            .unwrap()
            .is_none()
    );
    // The open connection was told, and a new one is closed the same way.
    let frame = next_close(&mut ws).await;
    assert_eq!(
        (u16::from(frame.code), frame.reason.to_string()),
        (1011, "The chat was deleted".to_string())
    );
    let (code, body) = server
        .api("DELETE", &format!("/api/chats/{id}"), None, true)
        .await;
    assert_eq!((code, body["code"].clone()), (404, json!("no_such_chat")));
    assert_eq!(server.chat_ids().await, [other["id"].as_i64().unwrap()]);
}

#[tokio::test]
async fn deleting_a_chat_keeps_what_is_not_provably_its_own_and_says_why() {
    let server = serve(Some("tok")).await;

    // The mark was removed by hand: the folder stays. The transcripts go.
    let (_, made) = server.make_chat().await;
    let plain = made["id"].as_i64().unwrap();
    std::fs::remove_file(server.chats.join(plain.to_string()).join(".serpiff-chat")).unwrap();
    let transcripts = server.write_chat_transcript(plain, "a");
    let (code, body) = server
        .api("DELETE", &format!("/api/chats/{plain}"), None, true)
        .await;
    assert_eq!(
        (code, body["notes"].clone()),
        (200, json!(["folder_not_managed"])),
        "{body}"
    );
    assert!(server.chats.join(plain.to_string()).is_dir());
    assert!(!transcripts.exists());

    // A folder that became a link is never followed; it stays, and so does its target.
    let (_, made) = server.make_chat().await;
    let linked = made["id"].as_i64().unwrap();
    let target = TempDir::new().unwrap();
    std::fs::write(target.path().join(".serpiff-chat"), "").unwrap();
    let dir = server.chats.join(linked.to_string());
    std::fs::remove_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(target.path(), &dir).unwrap();
    let (code, body) = server
        .api("DELETE", &format!("/api/chats/{linked}"), None, true)
        .await;
    assert_eq!(
        (code, body["notes"].clone()),
        (200, json!(["folder_link"])),
        "{body}"
    );
    assert!(target.path().join(".serpiff-chat").is_file());

    // A transcript that says another cwd keeps the directory (the name was shared).
    let (_, made) = server.make_chat().await;
    let shared = made["id"].as_i64().unwrap();
    let transcripts = server.write_chat_transcript(shared, "mine");
    let stranger =
        json!({"type":"user","cwd":"/somewhere/else","message":{"role":"user","content":"x"}});
    std::fs::write(
        transcripts.join("theirs.jsonl"),
        stranger.to_string() + "\n",
    )
    .unwrap();
    let (code, body) = server
        .api("DELETE", &format!("/api/chats/{shared}"), None, true)
        .await;
    assert_eq!(
        (code, body["notes"].clone()),
        (200, json!(["transcripts_not_ours"])),
        "{body}"
    );
    assert!(transcripts.join("theirs.jsonl").is_file() && transcripts.join("mine.jsonl").is_file());
    assert!(!server.chats.join(shared.to_string()).exists());

    // Nothing to remove is not a problem; a folder that is gone is told.
    let (_, made) = server.make_chat().await;
    let gone = made["id"].as_i64().unwrap();
    std::fs::remove_dir_all(server.chats.join(gone.to_string())).unwrap();
    let (code, body) = server
        .api("DELETE", &format!("/api/chats/{gone}"), None, true)
        .await;
    assert_eq!(
        (code, body["notes"].clone()),
        (200, json!(["folder_missing"])),
        "{body}"
    );
}

#[tokio::test]
async fn a_quit_mark_of_a_chat_is_offered_and_resumed_in_its_folder() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    server
        .service
        .store()
        .set_ui_language(serpiff_i18n::UiLanguage::En)
        .unwrap();
    let (_, made) = server.make_chat().await;
    let id = made["id"].as_i64().unwrap();
    let owner = standalone_owner(id);
    let chat = server
        .service
        .store()
        .get_standalone_claude_chat(serpiff_core::store::StandaloneId(id))
        .unwrap()
        .unwrap()
        .id;
    let cwd = server.chats.join(id.to_string()).canonicalize().unwrap();
    let transcripts =
        serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    std::fs::create_dir_all(&transcripts).unwrap();
    let line = json!({"type":"user","cwd":cwd,"message":{"role":"user","content":"hello"}});
    std::fs::write(
        transcripts.join(format!("{BOT_CONVERSATION}.jsonl")),
        line.to_string() + "\n",
    )
    .unwrap();
    let store = server.service.store();
    store
        .set_claude_chat_session_id(chat, Some(BOT_CONVERSATION))
        .unwrap();
    store.set_claude_chat_title(chat, Some("talk")).unwrap();
    store
        .put_chat_resumes(&[ChatResume {
            chat_id: chat,
            claude_session_id: BOT_CONVERSATION.to_string(),
            model: "opus".into(),
            mode: "default".into(),
            prompt: "go on".into(),
            kind: ChatResumeKind::Quit,
            state: ChatResumeState::Tasks,
            effort: "high".into(),
        }])
        .unwrap();
    let (hub, control) = after_restart(&server);
    let found = control.list_resumable(true).await;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].owner, owner);
    assert_eq!(
        (
            found[0].repo.as_str(),
            found[0].session_name.as_str(),
            found[0].title.as_deref()
        ),
        ("", "", Some("talk"))
    );
    // The name the owner gave is the one the list shows.
    let (code, _) = server
        .api(
            "PATCH",
            &format!("/api/chats/{id}"),
            Some(json!({"title": "Mine"})),
            true,
        )
        .await;
    assert_eq!(code, 200);
    let found = control.list_resumable(true).await;
    assert_eq!(
        (found[0].session_name.as_str(), found[0].title.as_deref()),
        ("", Some("Mine"))
    );
    let (started, handles) = control.resume_chosen(true, &[chat]).await;
    assert_eq!(started, [chat]);
    assert_eq!(resumed(handles).await, [true]);
    wait_for("the resumed process", || {
        server.recorded("stdin").contains("go on")
    })
    .await;
    let starts = server.recorded("starts");
    assert!(
        starts.contains(&format!("--resume {BOT_CONVERSATION}")),
        "{starts}"
    );
    assert!(starts.contains("--effort high"), "{starts}");
    assert!(!starts.contains("--settings"), "{starts}");
    assert_eq!(server.recorded("cwds").trim(), cwd.display().to_string());
    assert!(hub.activity(owner, chat).is_some());
    hub.stop_all().await;
}

#[tokio::test]
async fn a_chats_mark_is_dropped_when_its_folder_is_gone() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    let (_, made) = server.make_chat().await;
    let id = made["id"].as_i64().unwrap();
    let chat = server
        .service
        .store()
        .get_standalone_claude_chat(serpiff_core::store::StandaloneId(id))
        .unwrap()
        .unwrap()
        .id;
    let dir = server.chats.join(id.to_string());
    let cwd = dir.canonicalize().unwrap();
    let transcripts =
        serpiff_core::claude_chat::transcript::transcript_dir(server.home.path(), &cwd);
    std::fs::create_dir_all(&transcripts).unwrap();
    let line = json!({"type":"user","cwd":cwd,"message":{"role":"user","content":"hello"}});
    std::fs::write(
        transcripts.join(format!("{BOT_CONVERSATION}.jsonl")),
        line.to_string() + "\n",
    )
    .unwrap();
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some(BOT_CONVERSATION))
        .unwrap();
    server
        .service
        .store()
        .put_chat_resumes(&[ChatResume {
            chat_id: chat,
            claude_session_id: BOT_CONVERSATION.to_string(),
            model: "opus".into(),
            mode: "default".into(),
            prompt: "go on".into(),
            kind: ChatResumeKind::Quit,
            state: ChatResumeState::Answering,
            effort: "medium".into(),
        }])
        .unwrap();
    let (_hub, control) = after_restart(&server);
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(control.list_resumable(true).await.is_empty());
    assert!(quit_rows(&server).is_empty());
}

#[tokio::test]
async fn a_chats_conversations_are_listed_with_the_one_the_chat_has() {
    let server = serve(Some("tok")).await;
    let (_, made) = server.make_chat().await;
    let id = made["id"].as_i64().unwrap();
    let chat = server
        .service
        .store()
        .get_standalone_claude_chat(serpiff_core::store::StandaloneId(id))
        .unwrap()
        .unwrap()
        .id;
    server.write_chat_transcript(id, BOT_CONVERSATION);
    server
        .service
        .store()
        .set_claude_chat_session_id(chat, Some(BOT_CONVERSATION))
        .unwrap();
    let (code, list) = server
        .api(
            "GET",
            &format!("/api/chats/{id}/claude/sessions"),
            None,
            true,
        )
        .await;
    assert_eq!(code, 200, "{list}");
    assert_eq!(list[0]["session_id"], BOT_CONVERSATION);
    assert_eq!(list[0]["chat_id"], chat.0);
}

#[tokio::test]
async fn an_empty_chat_without_its_folder_is_not_reused() {
    let server = serve(Some("tok")).await;
    let (_, first) = server.make_chat().await;
    let id = first["id"].as_i64().unwrap();
    std::fs::remove_dir_all(server.chats.join(id.to_string())).unwrap();
    let (code, second) = server.make_chat().await;
    assert_eq!(code, 201, "{second}");
    assert_ne!(second["id"].as_i64().unwrap(), id);
    assert!(server.chats.join(second["id"].to_string()).is_dir());
    // A folder that became a link is not a place to run either.
    let linked = second["id"].as_i64().unwrap();
    let dir = server.chats.join(linked.to_string());
    let target = TempDir::new().unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(target.path(), &dir).unwrap();
    let (code, third) = server.make_chat().await;
    assert_eq!(code, 201, "{third}");
    // The one that still has its folder is reused.
    let (code, again) = server.make_chat().await;
    assert_eq!((code, &again["id"]), (200, &third["id"]));
}

#[tokio::test]
async fn a_folder_name_is_not_one_claude_code_has_transcripts_for() {
    let server = serve(Some("tok")).await;
    let taken = serpiff_core::claude_chat::transcript::transcript_dir(
        server.home.path(),
        &server.chats.join("1"),
    );
    std::fs::create_dir_all(&taken).unwrap();
    let (code, made) = server.make_chat().await;
    assert_eq!((code, &made["id"]), (201, &json!(1)), "{made}");
    let folder = server
        .service
        .store()
        .get_standalone(serpiff_core::store::StandaloneId(1))
        .unwrap()
        .unwrap()
        .folder;
    assert_eq!(folder, "1-2");
    assert!(server.chats.join("1-2/.serpiff-chat").is_file());
    assert!(!server.chats.join("1").exists());
}

#[tokio::test]
async fn a_chat_has_one_conversation_and_stop_is_refused() {
    let server = serve(Some("tok")).await;
    let (_, made) = server.make_chat().await;
    let id = made["id"].as_i64().unwrap();
    let mut ws = server.connect_chat_of(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    let pid: u32 = server.recorded("pid").trim().parse().unwrap();
    send(&mut ws, json!({"type":"stop"})).await;
    let events = read_until(&mut ws, is("error")).await;
    let error = events.last().unwrap();
    assert_eq!(
        (error["status"].clone(), error["code"].clone()),
        (json!(400), json!("invalid_chat"))
    );
    // The process runs on, and the connection is still the chat's.
    assert!(process_alive(pid));
    send(&mut ws, json!({"type":"send","text":"still here"})).await;
    read_until(&mut ws, is("result")).await;
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_name_the_owner_gave_survives_every_start_and_the_first_message() {
    let server = serve_with(Some("tok"), RESUMABLE_CLAUDE, GRACE).await;
    let title_of = |id: i64| {
        let server = &server;
        async move {
            let (_, list) = server.api("GET", "/api/chats", None, true).await;
            list.as_array()
                .unwrap()
                .iter()
                .find(|c| c["id"] == id)
                .unwrap()["title"]
                .clone()
        }
    };
    // Renamed before anything was said: the first message does not name it again.
    let (_, made) = server.make_chat().await;
    let id = made["id"].as_i64().unwrap();
    let uri = format!("/api/chats/{id}");
    let (code, _) = server
        .api("PATCH", &uri, Some(json!({"title": "Mine"})), true)
        .await;
    assert_eq!(code, 200);
    assert_eq!(title_of(id).await, "Mine");
    let mut ws = server.connect_chat_of(id).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"hello there"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(title_of(id).await, "Mine");
    // The chat's own name is the first message's; the owner's is shown over it.
    let chat = server
        .service
        .store()
        .get_standalone_claude_chat(serpiff_core::store::StandaloneId(id))
        .unwrap()
        .unwrap();
    assert_eq!(chat.title.as_deref(), Some("hello there"));
    drop(ws);

    // Renamed after the first message, then started again as a resume of the conversation.
    let (_, other) = server.make_chat().await;
    let other = other["id"].as_i64().unwrap();
    let mut ws = server.connect_chat_of(other).await;
    read_until(&mut ws, is("replayed")).await;
    start(&mut ws).await;
    read_until(&mut ws, is("init")).await;
    send(&mut ws, json!({"type":"send","text":"first words"})).await;
    read_until(&mut ws, is("result")).await;
    assert_eq!(title_of(other).await, "first words");
    let conversation = server
        .service
        .store()
        .get_standalone_claude_chat(serpiff_core::store::StandaloneId(other))
        .unwrap()
        .unwrap()
        .claude_session_id
        .unwrap();
    let (code, _) = server
        .api(
            "PATCH",
            &format!("/api/chats/{other}"),
            Some(json!({"title": "Renamed"})),
            true,
        )
        .await;
    assert_eq!(code, 200);
    server.write_chat_transcript(other, &conversation);
    send(
        &mut ws,
        json!({"type":"start","model":"opus","mode":"default","resume":{"session_id": conversation}}),
    )
    .await;
    read_until(&mut ws, is("init")).await;
    assert_eq!(title_of(other).await, "Renamed");
    server.hub.stop_all().await;
}
