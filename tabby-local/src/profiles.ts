import * as os from 'os'
import { execFile } from 'mz/child_process'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import deepClone from 'clone-deep'
import { Injectable, Inject } from '@angular/core'
import { ProfileProvider, NewTabParameters, ConfigService, SplitTabComponent, AppService, PartialProfile, ProfileStatus, NotificationsService, TranslateService } from 'tabby-core'
import { TerminalTabComponent } from './components/terminalTab.component'
import { LocalProfileSettingsComponent } from './components/localProfileSettings.component'
import { ShellProvider, Shell, SessionOptions, LocalProfile } from './api'
import { ensureTmuxRestored } from './tmux'

interface TmuxSessionInfo {
    cwd: string
    currentCommand: string
    shellPID: number
    attention: boolean
    working: boolean
    /** Unix time (ms) of the window's last output */
    activityAt: number
    sshDestination?: string
    sshCommandLine?: string
}

/**
 * tmux session option that asks the sidebar for attention, e.g. from a Claude Code Stop hook:
 * `tmux set-option -t "$TMUX_PANE" @tabby-attention 1` (cleared when the profile's tab is viewed)
 */
const TMUX_ATTENTION_OPTION = '@tabby-attention'

/**
 * tmux session option set while something works in the session, e.g. from a Claude Code
 * UserPromptSubmit hook (unset again by its Stop / Notification hooks)
 */
const TMUX_WORKING_OPTION = '@tabby-working'

/**
 * @tabby-working only counts while the session keeps producing output (Claude's spinner redraws
 * constantly), so an interrupted reply that never reaches the Stop hook stops showing as working
 */
const WORKING_ACTIVITY_TIMEOUT_MS = 20000

/**
 * Executables that speak the tmux command line: tmux itself and psmux, the native Windows
 * port (installed as psmux, pmux and tmux)
 */
const TMUX_COMMANDS = new Set(['tmux', 'psmux', 'pmux'])

/**
 * psmux never advances #{window_activity} past the session's creation time, so on Windows
 * output is detected by watching the pane's contents change instead
 */
const TMUX_REPORTS_ACTIVITY = process.platform !== 'win32'

/** Keeps the polled commands from flashing a console window on Windows */
const EXEC_OPTIONS = { windowsHide: true }

/** How long a process listing is reused; listing takes most of a second on Windows */
const PROCESS_LIST_TTL_MS = process.platform === 'win32' ? 5000 : 0

/** localStorage key for the last known directory of each tmux session */
const SESSION_PATHS_KEY = 'tmuxSessionPaths'

/** Foreground commands that mean the pane is idle at a prompt */
const SHELL_COMMANDS = new Set([
    'bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'xonsh', 'elvish', 'pwsh', 'tmux',
    'powershell', 'cmd', 'psmux', 'pmux',
])

/**
 * Long-lived interactive programs: running them is not a job in progress, so they neither show as
 * busy nor flag the profile when they exit. Claude reports its own state through the hook options.
 */
const INTERACTIVE_COMMANDS = new Set([
    'claude', 'vim', 'nvim', 'vi', 'view', 'nano', 'micro', 'hx', 'emacs', 'less', 'more', 'most', 'man',
    'top', 'htop', 'btop', 'atop', 'ssh', 'mosh', 'mosh-client', 'telnet', 'lazygit', 'tig', 'ranger', 'yazi', 'nnn', 'mc',
    'wsl',
])

/**
 * Name of the program behind a command or path, comparable across platforms:
 * `C:\Windows\System32\OpenSSH\ssh.exe` and psmux's `PING` become `ssh` and `ping`
 */
function executableName (command: string): string {
    const name = command.replace(/^.*[\\/]/, '')
    if (process.platform !== 'win32') {
        return name
    }
    return name.replace(/\.(exe|cmd|bat|com)$/i, '').toLowerCase()
}

/** Splits a Windows command line into arguments, honouring double quotes */
function splitWindowsCommandLine (commandLine: string): string[] {
    return (commandLine.match(/(?:[^\s"]+|"[^"]*"?)+/g) ?? []).map(x => x.replace(/"/g, ''))
}

interface ProcessInfo {
    pid: number
    ppid: number
    args: string
    argv: string[]
}

@Injectable({ providedIn: 'root' })
export class LocalProfilesService extends ProfileProvider<LocalProfile> {
    id = 'local'
    name = _('Local terminal')
    settingsComponent = LocalProfileSettingsComponent
    configDefaults = {
        options: {
            restoreFromPTYID: null,
            command: '',
            args: [],
            homeDirArgs: [],
            cwd: null,
            env: {
                __nonStructural: true,
            },
            width: null,
            height: null,
            shellType: null,
            pauseAfterExit: false,
            runAsAdministrator: false,
            fsBase: null,
        },
    }

    constructor (
        private app: AppService,
        private config: ConfigService,
        private notifications: NotificationsService,
        private translate: TranslateService,
        @Inject(ShellProvider) private shellProviders: ShellProvider[],
    ) {
        super()
    }

    async getBuiltinProfiles (): Promise<PartialProfile<LocalProfile>[]> {
        return (await this.getShells()).map(shell => ({
            id: `local:${shell.id}`,
            type: 'local',
            name: shell.name,
            icon: shell.icon,
            options: this.optionsFromShell(shell),
            isBuiltin: true,
        }))
    }

    private tmuxSessionsCache: { at: number, command: string, sessions: Promise<Map<string, TmuxSessionInfo>> }|null = null
    private processListCache: { at: number, processes: Promise<ProcessInfo[]> }|null = null
    /** `command\0session` -> last seen pane contents, for sessions flagged as working */
    private paneSnapshots = new Map<string, { at: number, contents: string, changedAt: number, pending: Promise<number>|null }>()

    /** For profiles that run `tmux new-session -s NAME` / `tmux attach -t NAME`: reports whether NAME exists */
    async getProfileStatus (profile: PartialProfile<LocalProfile>): Promise<ProfileStatus|null> {
        const session = this.getTmuxSessionName(profile)
        if (session === null) {
            return null
        }
        const command = profile.options?.command ?? 'tmux'
        const sessions = await this.listTmuxSessions(command)
        const info = sessions.get(session)
        if (!info) {
            this.paneSnapshots.delete(`${command}\0${session}`)
            return { active: false, description: `tmux session "${session}" is not running` }
        }
        const flags = {
            attention: info.attention,
            working: info.working && Date.now() - await this.getLastOutputTime(command, session, info) < WORKING_ACTIVITY_TIMEOUT_MS,
            busy: this.isJobCommand(info.currentCommand),
        }
        if (info.sshDestination) {
            const host = info.sshDestination.replace(/^.*@/, '').replace(/:\d+$/, '')
            return {
                active: true,
                description: `tmux session "${session}" is connected to ${info.sshDestination} over ssh: ${info.sshCommandLine}`,
                detail: info.sshCommandLine ?? `ssh ${info.sshDestination}`,
                detailShort: host,
                ...flags,
            }
        }
        return {
            active: true,
            description: `tmux session "${session}" is running${info.cwd ? ` in ${info.cwd}` : ''}`,
            detail: info.cwd ? this.abbreviateHome(info.cwd) : undefined,
            ...flags,
        }
    }

    private isJobCommand (command: string): boolean {
        const name = command.replace(/^-/, '')
        return !!name && !SHELL_COMMANDS.has(name) && !INTERACTIVE_COMMANDS.has(name)
    }

    async clearProfileAttention (profile: PartialProfile<LocalProfile>): Promise<void> {
        const session = this.getTmuxSessionName(profile)
        if (session === null) {
            return
        }
        // `=NAME:` matches the session name exactly, so numeric names are not read as window indexes
        await execFile(profile.options?.command ?? 'tmux', ['set-option', '-t', `=${session}:`, '-u', TMUX_ATTENTION_OPTION], EXEC_OPTIONS)
        this.tmuxSessionsCache = null
    }

    /** Unix time (ms) of the session's last output */
    private async getLastOutputTime (command: string, session: string, info: TmuxSessionInfo): Promise<number> {
        const key = `${command}\0${session}`
        if (TMUX_REPORTS_ACTIVITY) {
            return info.activityAt
        }
        if (!info.working) {
            this.paneSnapshots.delete(key)
            return info.activityAt
        }
        const now = Date.now()
        let entry = this.paneSnapshots.get(key)
        if (!entry) {
            // the flag was just raised, which counts as activity
            entry = { at: 0, contents: '', changedAt: now, pending: null }
            this.paneSnapshots.set(key, entry)
        }
        if (entry.pending) {
            return entry.pending
        }
        if (now - entry.at < 900) {
            return entry.changedAt
        }
        const snapshot = entry
        snapshot.at = now
        const pending = execFile(command, ['capture-pane', '-p', '-t', `=${session}:`], EXEC_OPTIONS).then(([stdout]) => {
            const contents = stdout.toString()
            if (contents !== snapshot.contents) {
                snapshot.contents = contents
                snapshot.changedAt = Date.now()
            }
            return snapshot.changedAt
        }).catch(() => snapshot.changedAt).finally(() => {
            snapshot.pending = null
        })
        snapshot.pending = pending
        return pending
    }

    getTmuxSessionName (profile: PartialProfile<LocalProfile>): string|null {
        const command = profile.options?.command ?? ''
        if (!TMUX_COMMANDS.has(executableName(command))) {
            return null
        }
        const args = (profile.options?.args ?? []).map(String)
        for (let i = 0; i < args.length - 1; i++) {
            if (args[i] === '-s' || args[i] === '-t') {
                return args[i + 1].replace(/^=/, '')
            }
        }
        return null
    }

    private abbreviateHome (dir: string): string {
        if (process.platform === 'win32') {
            const home = os.homedir()
            const lower = dir.toLowerCase()
            if (home && (lower === home.toLowerCase() || lower.startsWith(home.toLowerCase() + '\\'))) {
                return '~' + dir.slice(home.length)
            }
            return dir
        }
        const home = process.env.HOME
        if (home && (dir === home || dir.startsWith(home + '/'))) {
            return '~' + dir.slice(home.length)
        }
        return dir
    }

    /** session name -> state of the session's active pane */
    private listTmuxSessions (command: string): Promise<Map<string, TmuxSessionInfo>> {
        const now = Date.now()
        if (!this.tmuxSessionsCache || this.tmuxSessionsCache.command !== command || now - this.tmuxSessionsCache.at > 300) {
            this.tmuxSessionsCache = {
                at: now,
                command,
                sessions: this.queryTmuxSessions(command).catch(() => new Map<string, TmuxSessionInfo>()),
            }
        }
        return this.tmuxSessionsCache.sessions
    }

    private async queryTmuxSessions (command: string): Promise<Map<string, TmuxSessionInfo>> {
        // Without a UTF-8 locale in its environment (none is set when the app is launched from the
        // Dock or a desktop launcher) tmux sanitises its output, turning the tab separators and any
        // non-ASCII path into "_"; -u declares UTF-8 output regardless of the environment
        const [stdout] = await execFile(command, ['-u', 'list-sessions', '-F', `#S\t#{pane_pid}\t#{pane_current_command}\t#{${TMUX_ATTENTION_OPTION}}\t#{${TMUX_WORKING_OPTION}}\t#{window_activity}\t#{pane_current_path}`], EXEC_OPTIONS)
        const sessions = new Map<string, TmuxSessionInfo>()
        for (const line of stdout.toString().split(/\r?\n/).filter(x => x)) {
            const [name, pid, currentCommand, attention, working, activity, ...rest] = line.split('\t')
            sessions.set(name, {
                cwd: rest.join('\t'),
                // psmux reports the executable's name as Windows has it, e.g. "PING"
                currentCommand: executableName(currentCommand),
                shellPID: parseInt(pid),
                attention: !!attention && attention !== '0',
                working: !!working && working !== '0',
                activityAt: parseInt(activity) * 1000 || 0,
            })
        }

        // When the pane's foreground program is ssh, show where it is connected instead of the
        // (meaningless) local directory of the ssh process
        const sshSessions = [...sessions.values()].filter(x => x.currentCommand === 'ssh' && x.shellPID)
        // tmux names the foreground process after its executable, which for launchers such as
        // Claude Code is a versioned binary ("2.1.326") rather than the command the user ran, so
        // an unknown name is checked against the interactive programs in the pane's process tree
        const unknownSessions = [...sessions.values()].filter(x => x.shellPID && this.isJobCommand(x.currentCommand))
        if (sshSessions.length || unknownSessions.length) {
            const processes = await this.listProcesses()
            for (const info of unknownSessions) {
                const interactive = this.findInteractiveProcess(info.shellPID, processes)
                if (interactive) {
                    info.currentCommand = interactive
                }
            }
            for (const info of sshSessions) {
                const ssh = this.findSSHProcess(info.shellPID, processes)
                if (ssh) {
                    info.sshDestination = this.parseSSHDestination(ssh.argv.slice(1)) ?? undefined
                    info.sshCommandLine = ['ssh', ...ssh.argv.slice(1)].join(' ')
                }
            }
        }
        this.rememberSessionPaths(sessions)
        return sessions
    }

    /** session name -> directory of its active pane when last seen; survives the session itself */
    private rememberSessionPaths (sessions: Map<string, TmuxSessionInfo>): void {
        const paths = this.loadSessionPaths()
        let changed = false
        for (const [name, info] of sessions) {
            if (info.cwd && paths[name] !== info.cwd) {
                paths[name] = info.cwd
                changed = true
            }
        }
        if (changed) {
            try {
                window.localStorage.setItem(SESSION_PATHS_KEY, JSON.stringify(paths))
            } catch {
                // storage unavailable: the paths are a convenience only
            }
        }
    }

    private loadSessionPaths (): Record<string, string> {
        try {
            const stored = JSON.parse(window.localStorage.getItem(SESSION_PATHS_KEY) ?? '{}')
            return typeof stored === 'object' && stored !== null ? stored : {}
        } catch {
            return {}
        }
    }

    private listProcesses (): Promise<ProcessInfo[]> {
        const now = Date.now()
        if (!this.processListCache || now - this.processListCache.at > PROCESS_LIST_TTL_MS) {
            const processes = process.platform === 'win32' ? this.queryWindowsProcesses() : this.queryProcesses()
            this.processListCache = { at: now, processes }
            processes.catch(() => {
                if (this.processListCache?.processes === processes) {
                    this.processListCache = null
                }
            })
        }
        return this.processListCache.processes
    }

    private async queryProcesses (): Promise<ProcessInfo[]> {
        const [stdout] = await execFile('ps', ['-axo', 'pid=,ppid=,args='])
        return stdout.toString().split('\n').map(line => {
            const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
            return m ? { pid: parseInt(m[1]), ppid: parseInt(m[2]), args: m[3], argv: m[3].split(/\s+/) } : null
        }).filter((x): x is ProcessInfo => !!x)
    }

    private async queryWindowsProcesses (): Promise<ProcessInfo[]> {
        // one "pid ppid command line" row per process, like the ps call above
        const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
            'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine | ' +
            'ForEach-Object { \'{0} {1} {2}\' -f $_.ProcessId, $_.ParentProcessId, ($_.CommandLine -replace \'\\s+\', \' \') }'
        const [stdout] = await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { ...EXEC_OPTIONS, maxBuffer: 16 * 1024 * 1024 })
        return stdout.toString().split(/\r?\n/).map(line => {
            const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
            return m ? { pid: parseInt(m[1]), ppid: parseInt(m[2]), args: m[3], argv: splitWindowsCommandLine(m[3]) } : null
        }).filter((x): x is ProcessInfo => !!x)
    }

    /** Walks the pane shell's descendants and returns the name of the first interactive program found */
    private findInteractiveProcess (shellPID: number, processes: ProcessInfo[]): string|null {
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
                const name = executableName(proc.argv[0] ?? '').replace(/^-/, '')
                if (INTERACTIVE_COMMANDS.has(name)) {
                    return name
                }
                queue.push(proc.pid)
            }
        }
        return null
    }

    /** Walks the pane shell's descendants and returns the first ssh process found */
    private findSSHProcess (shellPID: number, processes: ProcessInfo[]): { argv: string[] }|null {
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
                if (executableName(proc.argv[0] ?? '') === 'ssh') {
                    return { argv: proc.argv }
                }
                queue.push(proc.pid)
            }
        }
        return null
    }

    /** First positional argument of an ssh command line, skipping options that take a value */
    private parseSSHDestination (args: string[]): string|null {
        const optionsWithValue = new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-P', '-p', '-Q', '-R', '-S', '-W', '-w'])
        let user: string|null = null
        for (let i = 0; i < args.length; i++) {
            const arg = args[i]
            if (arg === '--') {
                return args[i + 1] ?? null
            }
            if (arg.startsWith('-')) {
                if (arg === '-l') {
                    user = args[++i] ?? null
                } else if (optionsWithValue.has(arg.slice(0, 2)) && arg.length === 2) {
                    i++
                }
                continue
            }
            const destination = arg.replace(/^ssh:\/\//, '').replace(/\/.*$/, '')
            return user && !destination.includes('@') ? `${user}@${destination}` : destination
        }
        return null
    }

    async getNewTabParameters (profile: LocalProfile): Promise<NewTabParameters<TerminalTabComponent>> {
        profile = deepClone({ ...profile })

        if (this.getTmuxSessionName(profile) !== null) {
            // A tmux client's directory only matters when it has to create the session, and then the
            // saved one should win: let continuum restore first and never inherit the active tab's cwd.
            await ensureTmuxRestored(profile.options.command, text => this.notifications.info(this.translate.instant(text)))
            if (!profile.options.cwd) {
                // The session is gone (exited, not in the saved state): start it again where it was
                // last seen, which is what the sidebar showed for it before it went away.
                const session = this.getTmuxSessionName(profile) ?? ''
                this.tmuxSessionsCache = null
                if (!(await this.listTmuxSessions(profile.options.command)).has(session)) {
                    profile.options.cwd = this.loadSessionPaths()[session] ?? null
                }
            }
        } else if (!profile.options.cwd && this.config.store.terminal.newTabInheritsCWD) {
            if (this.app.activeTab instanceof TerminalTabComponent && this.app.activeTab.session) {
                profile.options.cwd = await this.app.activeTab.session.getWorkingDirectory() ?? null
            }
            if (this.app.activeTab instanceof SplitTabComponent) {
                const focusedTab = this.app.activeTab.getFocusedTab()

                if (focusedTab instanceof TerminalTabComponent && focusedTab.session) {
                    profile.options.cwd = await focusedTab.session.getWorkingDirectory() ?? null
                }
            }
        }

        return {
            type: TerminalTabComponent,
            inputs: {
                profile,
            },
        }
    }

    async getShells (): Promise<Shell[]> {
        const shellLists = await Promise.all(this.config.enabledServices(this.shellProviders).map(x => x.provide()))
        return shellLists.reduce((a, b) => a.concat(b), [])
    }

    optionsFromShell (shell: Shell): SessionOptions {
        return {
            ...this.configDefaults.options,
            command: shell.command,
            args: shell.args ?? [],
            homeDirArgs: shell.homeDirArgs ?? [],
            env: shell.env,
            cwd: shell.cwd ?? null,
            shellType: shell.shellType ?? null,
            fsBase: shell.fsBase ?? null,
        }
    }

    getSuggestedName (profile: LocalProfile): string {
        return this.getDescription(profile)
    }

    getDescription (profile: PartialProfile<LocalProfile>): string {
        return profile.options?.command ?? ''
    }
}
