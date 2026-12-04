import { execFile } from 'mz/child_process'
import { Injectable, Injector } from '@angular/core'
import * as russh from 'russh'
import {
    PartialProfile, ProfilesService, LogService, Logger,
    TMUX_ATTENTION_OPTION, TMUX_LIST_SESSIONS_FORMAT, TmuxSessionState, TmuxProcessEntry,
    parseTmuxSessionList, isTmuxJobCommand, findInteractiveDescendant,
} from 'tabby-core'
import { SSHProfile } from '../api'
import { SSHSession } from '../session/ssh'
import { SSHMultiplexerService } from './sshMultiplexer.service'

/** tmux state of a remote host, as of one poll */
export interface RemoteTmuxState {
    /** The host's clock (Unix ms) when the sessions were listed, for comparing with activity times */
    now: number
    /** $HOME on the host, to abbreviate paths */
    home: string
    sessions: Map<string, TmuxSessionState>
}

/** Marks the end of the session list in the poll's output; the process list follows */
const PS_MARKER = '--tabby-ps--'

/**
 * One round trip reads everything the sidebar needs: the host's clock, its home directory, the
 * sessions, and a process list to recognise interactive programs behind versioned launchers.
 */
const POLL_COMMAND = `date +%s; echo "$HOME"; tmux -u list-sessions -F '${TMUX_LIST_SESSIONS_FORMAT}' 2>/dev/null; echo '${PS_MARKER}'; ps -eo pid=,ppid=,comm= 2>/dev/null`

/** How long a poll result is reused: a channel on an open connection is cheap, a new ssh process is not */
const TTL_OVER_SESSION_MS = 2000
const TTL_OVER_SSH_MS = 8000
/**
 * After a failed poll the next attempt waits this long. Short on purpose: a failed attempt costs
 * one quickly-failing ssh process, and the sidebar should turn back as soon as the network does.
 */
const RETRY_AFTER_FAILURE_MS = 2000
const EXEC_TIMEOUT_MS = 8000

/** Escapes a value for use inside single quotes in a POSIX shell command */
export function shellQuote (value: string): string {
    return value.replace(/'/g, `'\\''`)
}

interface HostEntry {
    at: number
    ttl: number
    /** The poll is still running: no new one starts until it settles, however long it takes */
    pending: boolean
    state: Promise<RemoteTmuxState|null>
    failures: number
    retryAt: number
    /** Why the last poll failed, shown on the profile so a misconfigured host explains itself */
    lastError: string|null
}

/**
 * Polls the tmux sessions of the hosts behind ssh profiles. An open Tabby connection to the host
 * (the multiplexer's session) runs the query on an exec channel; otherwise the system ssh client
 * connects non-interactively, when the profile is one it can log into without asking anything.
 */
@Injectable({ providedIn: 'root' })
export class SSHTmuxStatusService {
    private hosts = new Map<string, HostEntry>()
    private logger: Logger
    /**
     * Multiplexer sessions whose exec channel failed. A connection that silently lost its network
     * stays "open" until the TCP socket finally dies, so a failed session is not tried again; the
     * poll goes over the system ssh client until a new session to the host replaces it.
     */
    private deadSessions = new WeakSet<SSHSession>()

    // ProfilesService and the multiplexer are resolved on first use: this service is constructed
    // while ProfilesService itself is being built (it instantiates every ProfileProvider, and the
    // ssh provider needs this service), so injecting them in the constructor would be circular
    constructor (
        private injector: Injector,
        log: LogService,
    ) {
        this.logger = log.create('ssh-tmux-status')
    }

    private get profilesService (): ProfilesService {
        return this.injector.get(ProfilesService)
    }

    private get multiplexer (): SSHMultiplexerService {
        return this.injector.get(SSHMultiplexerService)
    }

    /** Sessions on the profile's host, or null when the host cannot be queried right now */
    getState (profile: PartialProfile<SSHProfile>): Promise<RemoteTmuxState|null> {
        const full = this.profilesService.getConfigProxyForProfile<SSHProfile>(profile)
        const key = this.hostKey(full)
        const now = Date.now()
        let entry = this.hosts.get(key)
        if (!entry || !entry.pending && now - entry.at > entry.ttl) {
            if (entry?.failures && now < entry.retryAt) {
                return entry.state
            }
            const previous = entry
            const fresh: HostEntry = {
                at: now,
                ttl: TTL_OVER_SESSION_MS,
                pending: true,
                failures: previous?.failures ?? 0,
                retryAt: 0,
                lastError: previous?.lastError ?? null,
                state: Promise.resolve(null),
            }
            fresh.state = this.poll(full, fresh).then(state => {
                fresh.pending = false
                fresh.failures = 0
                fresh.lastError = null
                return state
            }).catch(err => {
                fresh.pending = false
                fresh.failures += 1
                fresh.lastError = String(err?.message ?? err)
                fresh.retryAt = Date.now() + RETRY_AFTER_FAILURE_MS
                if (fresh.failures === 1) {
                    this.logger.warn(`tmux poll of ${key} failed: ${fresh.lastError}`)
                }
                return null
            })
            this.hosts.set(key, fresh)
            entry = fresh
        }
        return entry.state
    }

    /** Why the host's last poll failed, or null when it succeeded or never ran */
    lastError (profile: PartialProfile<SSHProfile>): string|null {
        const full = this.profilesService.getConfigProxyForProfile<SSHProfile>(profile)
        return this.hosts.get(this.hostKey(full))?.lastError ?? null
    }

    /** Unsets the attention option of a session on the profile's host */
    async clearAttention (profile: PartialProfile<SSHProfile>, session: string): Promise<void> {
        const full = this.profilesService.getConfigProxyForProfile<SSHProfile>(profile)
        // `=NAME:` matches the session name exactly, so numeric names are not read as window indexes
        await this.run(full, `tmux set-option -t '=${shellQuote(session)}:' -u ${TMUX_ATTENTION_OPTION} 2>/dev/null`)
        this.hosts.delete(this.hostKey(full))
    }

    /** Whether polling this profile is possible at all (an open connection, or a key-based login) */
    async canQuery (profile: PartialProfile<SSHProfile>): Promise<boolean> {
        const full = this.profilesService.getConfigProxyForProfile<SSHProfile>(profile)
        return !!await this.multiplexer.getSession(full) || this.systemSSHUsable(full)
    }

    private async poll (profile: SSHProfile, entry: HostEntry): Promise<RemoteTmuxState> {
        const output = await this.run(profile, POLL_COMMAND, entry)
        return this.parse(output)
    }

    private async run (profile: SSHProfile, command: string, entry?: HostEntry): Promise<string> {
        const session = await this.multiplexer.getSession(profile)
        let sessionError: Error|null = null
        if (session?.open && session.ssh instanceof russh.AuthenticatedSSHClient && !this.deadSessions.has(session)) {
            try {
                return await this.execOverSession(session, command)
            } catch (err) {
                sessionError = err instanceof Error ? err : new Error(String(err))
                this.deadSessions.add(session)
                this.logger.warn(`exec channel on the open connection to ${profile.options.host} failed (${sessionError.message}); polling over the system ssh client instead`)
            }
        }
        if (!this.systemSSHUsable(profile)) {
            if (sessionError) {
                throw new Error(`open connection unusable (${sessionError.message}) and the profile needs interactive login`)
            }
            throw new Error('no open connection and the profile needs interactive login')
        }
        if (entry) {
            entry.ttl = TTL_OVER_SSH_MS
        }
        return this.execOverSystemSSH(profile, command)
    }

    private execOverSession (session: SSHSession, command: string): Promise<string> {
        const client = session.ssh as russh.AuthenticatedSSHClient
        return new Promise<string>((resolve, reject) => {
            const chunks: Buffer[] = []
            let channel: russh.Channel|null = null
            let timer: ReturnType<typeof setTimeout>|null = null
            let done = false
            const finish = (err?: Error) => {
                if (done) {
                    return
                }
                done = true
                if (timer) {
                    clearTimeout(timer)
                }
                channel?.close().catch(() => null)
                if (err) {
                    reject(err)
                } else {
                    resolve(Buffer.concat(chunks).toString())
                }
            }
            timer = setTimeout(() => finish(new Error('remote command timed out')), EXEC_TIMEOUT_MS)
            client.openSessionChannel().then(ch => client.activateChannel(ch)).then(ch => {
                channel = ch
                ch.data$.subscribe(data => chunks.push(Buffer.from(data)))
                ch.eof$.subscribe(() => finish())
                ch.closed$.subscribe(() => finish())
                return ch.requestExec(command)
            }).catch(finish)
        })
    }

    private systemSSHUsable (profile: SSHProfile): boolean {
        const o = profile.options
        if (process.platform === 'win32' && !process.env.SystemRoot) {
            return false
        }
        return !o.jumpHost && !o.proxyCommand && !o.socksProxyHost && !o.httpProxyHost
            && o.auth !== 'password' && o.auth !== 'keyboardInteractive' && !!o.host
    }

    private async execOverSystemSSH (profile: SSHProfile, command: string): Promise<string> {
        const o = profile.options
        const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'LogLevel=ERROR', '-p', String(o.port ?? 22)]
        for (const key of o.privateKeys) {
            // vault references cannot be handed to the system client; file paths can
            if (/^[/~]|^[A-Za-z]:[\\/]/.test(key)) {
                args.push('-i', key)
            }
        }
        args.push(o.user ? `${o.user}@${o.host}` : o.host, command)
        try {
            const [stdout] = await execFile('ssh', args, { timeout: EXEC_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
            return stdout.toString()
        } catch (err) {
            // execFile's own message repeats the whole command line; keep what ssh said instead
            const e = err as { killed?: boolean, code?: number|string, stderr?: Buffer|string, message?: string }
            if (e.killed) {
                throw new Error(`ssh to ${o.host} timed out`)
            }
            const stderr = (e.stderr ?? '').toString().trim().split('\n')[0]
            throw new Error(stderr || `ssh exited with code ${e.code ?? '?'}`)
        }
    }

    private parse (output: string): RemoteTmuxState {
        const [head, psText = ''] = output.split(`${PS_MARKER}\n`)
        const lines = head.split(/\r?\n/)
        const now = parseInt(lines[0]) * 1000
        if (!now) {
            throw new Error(`unexpected poll output: ${head.slice(0, 80)}`)
        }
        const home = lines[1] ?? ''
        const sessions = parseTmuxSessionList(lines.slice(2).join('\n'))
        const unknown = [...sessions.values()].filter(x => x.shellPID && isTmuxJobCommand(x.currentCommand))
        if (unknown.length) {
            const processes: TmuxProcessEntry[] = psText.split(/\r?\n/).map(line => {
                const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
                return m ? { pid: parseInt(m[1]), ppid: parseInt(m[2]), name: m[3].replace(/^.*\//, '') } : null
            }).filter((x): x is TmuxProcessEntry => !!x)
            for (const info of unknown) {
                const interactive = findInteractiveDescendant(info.shellPID, processes)
                if (interactive) {
                    info.currentCommand = interactive
                }
            }
        }
        return { now, home, sessions }
    }

    private hostKey (profile: SSHProfile): string {
        const o = profile.options
        return `${o.user}@${o.host}:${o.port ?? 22}:${o.jumpHost ?? ''}:${o.proxyCommand ?? ''}`
    }
}
