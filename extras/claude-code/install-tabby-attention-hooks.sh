#!/bin/sh
# Installs (or removes) Claude Code hooks that drive this Tabby fork's profile sidebar for
# tmux profiles: the icon breathes while Claude works and bounces once it finishes a reply
# or asks for permission.
#
#   UserPromptSubmit,
#   PreToolUse          -> set @tabby-working, unset @tabby-attention  (icon breathes; PreToolUse
#                          also covers turns that start without a prompt, e.g. when a
#                          background task reports back)
#   Stop                -> unset @tabby-working, then either
#                            set @tabby-background  (background shells / agents still run: the
#                                                    icon gets a dot instead of bouncing), or
#                            unset @tabby-background, set @tabby-attention  (icon bounces)
#   Notification        -> unset @tabby-working, set @tabby-attention  (a permission prompt or
#                          question; the reminder Claude sends after a minute idle is skipped)
#   SessionEnd          -> unset @tabby-working and @tabby-background
#
# The sidebar clears @tabby-attention itself once the session's tab is looked at, and
# ignores @tabby-working once the session stops producing output (an interrupted reply).
# A conversation sent to the background runs under Claude's daemon, without $TMUX_PANE. The
# hooks then look in Claude's session records (an undocumented format) for the terminal that
# is showing it. They do nothing when there is none, or when Claude runs outside tmux.
#
# Usage: install-tabby-attention-hooks.sh [--uninstall]
# Works on macOS and Linux; needs python3. Edits $CLAUDE_CONFIG_DIR/settings.json
# (default ~/.claude/settings.json) and keeps a timestamped backup next to it.
set -eu

mode=install
case "${1:-}" in
    --uninstall) mode=uninstall ;;
    '') ;;
    -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
esac

if ! command -v python3 >/dev/null 2>&1; then
    echo "python3 is required (macOS: xcode-select --install)" >&2
    exit 1
fi

settings="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"
mkdir -p "$(dirname "$settings")"
if [ -f "$settings" ]; then
    backup="$settings.bak-$(date +%Y%m%d%H%M%S)"
    cp "$settings" "$backup"
    echo "backup: $backup"
fi

python3 - "$settings" "$mode" <<'PY'
import json, os, sys

path, mode = sys.argv[1], sys.argv[2]
MARKERS = ('@tabby-attention', '@tabby-working', '@tabby-background')
# The hook input is read once into $i. Without $TMUX_PANE (a conversation sent to the background)
# session_id -> jobId (background record) -> pane of the terminal that parked that job.
FIND_PANE = (
    'i=$(cat); p=$TMUX_PANE; [ -n "$p" ] || { d="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions"; '
    """s=$(printf '%s' "$i" | grep -o '"session_id" *: *"[0-9a-f-]*' | head -n1 | sed 's/.*"//'); j=; """
    """[ -n "$s" ] && j=$(sed -n '/"sessionId" *: *"'"$s"'"/s/.*"jobId" *: *"\\([0-9a-f]*\\)".*/\\1/p' "$d"/*.json | head -n1); """
    """[ -n "$j" ] && p=$(sed -n '/"parkedJobId" *: *"'"$j"'"/s/.*"tmux" *: *"[^"]*\\(%[0-9]*\\)".*/\\1/p' "$d"/*.json | head -n1); """
    '} 2>/dev/null; [ -n "$p" ] || exit 0; '
)
def tmux(*commands):
    return 'tmux ' + " ';' ".join('set-option -t "$p" ' + c for c in commands) + ' >/dev/null 2>&1'
def hook(body):
    return FIND_PANE + body + '; exit 0'
# a non-empty background_tasks array in the Stop input means work still runs
HAS_BACKGROUND = """printf '%s' "$i" | grep -q '"background_tasks" *: *\\[ *[^] ]'"""
IDLE_REMINDER = """printf '%s' "$i" | grep -q '"notification_type" *: *"idle_prompt"'"""
STOP = hook('if ' + HAS_BACKGROUND + '; then '
            + tmux('-u @tabby-working', '@tabby-background 1') + '; else '
            + tmux('-u @tabby-working', '-u @tabby-background', '@tabby-attention 1') + '; fi')
NOTIFY = hook(IDLE_REMINDER + ' || ' + tmux('-u @tabby-working', '@tabby-attention 1'))
START = hook(tmux('@tabby-working 1', '-u @tabby-attention'))
END = hook(tmux('-u @tabby-working', '-u @tabby-background'))
WANTED = {'Stop': STOP, 'Notification': NOTIFY, 'UserPromptSubmit': START, 'PreToolUse': START, 'SessionEnd': END}

settings = {}
if os.path.exists(path) and os.path.getsize(path) > 0:
    with open(path) as f:
        settings = json.load(f)
hooks = settings.setdefault('hooks', {})

# drop any earlier copy of these hooks so re-running stays idempotent
for event in list(hooks):
    groups = []
    for group in hooks[event]:
        group['hooks'] = [h for h in group.get('hooks', []) if not any(m in h.get('command', '') for m in MARKERS)]
        if group['hooks']:
            groups.append(group)
    if groups:
        hooks[event] = groups
    else:
        del hooks[event]

if mode == 'install':
    for event, command in WANTED.items():
        group = {'hooks': [{'type': 'command', 'command': command}]}
        if event == 'PreToolUse':
            group = {'matcher': '*', **group}
        hooks.setdefault(event, []).append(group)
if not hooks:
    del settings['hooks']

tmp = path + '.tmp'
with open(tmp, 'w') as f:
    json.dump(settings, f, indent=2, ensure_ascii=False)
    f.write('\n')
os.replace(tmp, path)
print(('installed' if mode == 'install' else 'removed') + ' Tabby attention hooks in ' + path)
PY

if [ "$mode" = install ] && ! command -v tmux >/dev/null 2>&1; then
    echo "note: tmux is not on PATH here; the hooks only act inside tmux sessions" >&2
fi
echo "restart running Claude Code sessions (or run /hooks) to pick up the change"
