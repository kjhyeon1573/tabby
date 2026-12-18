/**
 * What the profile sidebar knows about tmux sessions, shared by the providers that watch them:
 * the local one runs tmux on this machine, the ssh one asks the remote host.
 */

/**
 * tmux session option that asks the sidebar for attention, e.g. from a Claude Code Stop hook:
 * `tmux set-option -t "$TMUX_PANE" @tabby-attention 1` (cleared when the profile's tab is viewed)
 */
export const TMUX_ATTENTION_OPTION = '@tabby-attention'

/**
 * tmux session option set while something works in the session, e.g. from a Claude Code
 * UserPromptSubmit hook (unset again by its Stop / Notification hooks)
 */
export const TMUX_WORKING_OPTION = '@tabby-working'

/**
 * tmux session option set while background work started in the session is still running after
 * the foreground finished, e.g. from a Claude Code Stop hook whose input lists background tasks
 * (unset by the Stop hook that finds none). Unlike @tabby-working it does not need output.
 */
export const TMUX_BACKGROUND_OPTION = '@tabby-background'

/**
 * @tabby-working only counts while the session keeps producing output (Claude's spinner redraws
 * constantly), so an interrupted reply that never reaches the Stop hook stops showing as working
 */
export const TMUX_WORKING_ACTIVITY_TIMEOUT_MS = 20000

/** Foreground commands that mean the pane is idle at a prompt */
export const TMUX_SHELL_COMMANDS = new Set([
    'bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'xonsh', 'elvish', 'pwsh', 'tmux',
    'powershell', 'cmd', 'psmux', 'pmux',
])

/**
 * Long-lived interactive programs: running them is not a job in progress, so they neither show as
 * busy nor flag the profile when they exit. Claude reports its own state through the hook options.
 */
export const TMUX_INTERACTIVE_COMMANDS = new Set([
    'claude', 'vim', 'nvim', 'vi', 'view', 'nano', 'micro', 'hx', 'emacs', 'less', 'more', 'most', 'man',
    'top', 'htop', 'btop', 'atop', 'ssh', 'mosh', 'mosh-client', 'telnet', 'lazygit', 'tig', 'ranger', 'yazi', 'nnn', 'mc',
    'wsl',
])

/** One tab-separated line per session for `tmux list-sessions -F`, read back by parseTmuxSessionList */
export const TMUX_LIST_SESSIONS_FORMAT = `#S\t#{pane_pid}\t#{pane_current_command}\t#{${TMUX_ATTENTION_OPTION}}\t#{${TMUX_WORKING_OPTION}}\t#{${TMUX_BACKGROUND_OPTION}}\t#{window_activity}\t#{pane_current_path}`

/** State of a tmux session's active pane, as listed by TMUX_LIST_SESSIONS_FORMAT */
export interface TmuxSessionState {
    name: string
    cwd: string
    currentCommand: string
    shellPID: number
    attention: boolean
    working: boolean
    background: boolean
    /** Unix time (ms, on the clock of the machine running tmux) of the window's last output */
    activityAt: number
}

/**
 * Parses `tmux list-sessions -F TMUX_LIST_SESSIONS_FORMAT` output. `commandName` normalises the
 * foreground command (psmux reports Windows executable names such as "PING").
 */
export function parseTmuxSessionList (stdout: string, commandName: (command: string) => string = x => x): Map<string, TmuxSessionState> {
    const sessions = new Map<string, TmuxSessionState>()
    for (const line of stdout.split(/\r?\n/).filter(x => x)) {
        const fields = line.split('\t')
        if (fields.length < 7) {
            continue
        }
        const [name, pid, currentCommand, attention, working, background, activity, ...rest] = fields
        sessions.set(name, {
            name,
            cwd: rest.join('\t'),
            currentCommand: commandName(currentCommand),
            shellPID: parseInt(pid),
            attention: !!attention && attention !== '0',
            working: !!working && working !== '0',
            background: !!background && background !== '0',
            activityAt: parseInt(activity) * 1000 || 0,
        })
    }
    return sessions
}

/** Whether a pane's foreground command is a job in progress (neither a shell prompt nor an interactive program) */
export function isTmuxJobCommand (command: string): boolean {
    const name = command.replace(/^-/, '')
    return !!name && !TMUX_SHELL_COMMANDS.has(name) && !TMUX_INTERACTIVE_COMMANDS.has(name)
}

/** A process as needed to walk a pane's process tree */
export interface TmuxProcessEntry {
    pid: number
    ppid: number
    /** Executable name (no path), e.g. from `ps -o comm=` */
    name: string
}

/**
 * tmux names the foreground process after its executable, which for launchers such as Claude Code
 * is a versioned binary ("2.1.326") rather than the command the user ran, so an unknown name is
 * checked against the interactive programs in the pane shell's descendants. Returns the first found.
 */
export function findInteractiveDescendant (shellPID: number, processes: TmuxProcessEntry[]): string|null {
    const queue = [shellPID]
    const seen = new Set<number>()
    while (queue.length) {
        const pid = queue.shift()!
        if (seen.has(pid)) {
            continue
        }
        seen.add(pid)
        for (const proc of processes) {
            if (proc.ppid !== pid) {
                continue
            }
            const name = proc.name.replace(/^-/, '')
            if (TMUX_INTERACTIVE_COMMANDS.has(name)) {
                return name
            }
            queue.push(proc.pid)
        }
    }
    return null
}

/**
 * Session name from the arguments of a tmux command line: `new-session -s NAME`, `new -A -s NAME`,
 * `attach-session -t NAME`, `attach -t NAME`, `a -t NAME`. Null when the command names no session.
 */
export function tmuxSessionNameFromArgs (args: string[]): string|null {
    for (let i = 0; i < args.length - 1; i++) {
        if (args[i] === '-s' || args[i] === '-t') {
            return args[i + 1].replace(/^=/, '').replace(/:.*$/, '') || null
        }
    }
    return null
}
