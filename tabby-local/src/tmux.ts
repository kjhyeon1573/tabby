import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execFile } from 'mz/child_process'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import { PartialProfile } from 'tabby-core'
import { LocalProfile } from './api'

/** Detached placeholder session that boots the tmux server so tmux-continuum can restore into it */
const BOOTSTRAP_SESSION = 'tabby-restore'

/** How long to wait for tmux-continuum to launch the resurrect restore script after the server starts */
const RESTORE_START_TIMEOUT_MS = 6000

/** How long a running restore may take before we attach anyway */
const RESTORE_FINISH_TIMEOUT_MS = 45000

const POLL_MS = 200

function sleep (ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
}

export function isTmuxProfile (profile: PartialProfile<LocalProfile>|null|undefined): boolean {
    const command = profile?.options?.command ?? ''
    return path.basename(command) === 'tmux'
}

async function tmuxOk (command: string, args: string[]): Promise<boolean> {
    try {
        await execFile(command, ['-u', ...args])
        return true
    } catch {
        return false
    }
}

/** True while tmux-resurrect's restore.sh (started by tmux-continuum) is running */
async function restoreRunning (): Promise<boolean> {
    try {
        await execFile('pgrep', ['-f', 'tmux-resurrect/scripts/restore.sh'])
        return true
    } catch {
        return false
    }
}

function readIfExists (file: string): string {
    try {
        return fs.readFileSync(file, 'utf8')
    } catch {
        return ''
    }
}

/** Whether the user's tmux config asks tmux-continuum to restore sessions automatically */
function continuumRestoreConfigured (): boolean {
    const home = os.homedir()
    const candidates = [
        path.join(home, '.tmux.conf'),
        path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'tmux', 'tmux.conf'),
    ]
    return candidates.some(file => {
        const text = readIfExists(file)
        return text.includes('tmux-continuum') && /@continuum-restore\s+['"]?on/.test(text)
    })
}

async function bootstrap (command: string, onStatus?: (text: string) => void): Promise<void> {
    if (process.platform === 'win32') {
        return
    }
    if (await tmuxOk(command, ['list-sessions'])) {
        return // server already up: nothing to restore
    }
    if (!continuumRestoreConfigured()) {
        return
    }
    onStatus?.(_('Restoring saved tmux sessions…'))
    if (!await tmuxOk(command, ['new-session', '-d', '-s', BOOTSTRAP_SESSION, '-c', os.homedir()])) {
        return
    }
    const started = Date.now()
    let seen = false
    while (Date.now() - started < RESTORE_FINISH_TIMEOUT_MS) {
        if (await restoreRunning()) {
            seen = true
        } else if (seen || Date.now() - started > RESTORE_START_TIMEOUT_MS) {
            break
        }
        await sleep(POLL_MS)
    }
    // `=NAME` matches the name exactly; the kill may legitimately fail if the restore removed it
    await tmuxOk(command, ['kill-session', '-t', `=${BOOTSTRAP_SESSION}`])
}

let inFlight: Promise<void>|null = null

/**
 * Makes sure tmux-continuum has restored the saved sessions before a tmux profile attaches.
 *
 * After a reboot the first `tmux new-session -A -s NAME` would create an empty NAME session, and
 * tmux-resurrect then restores *into* that pane (it treats a lone pane as "restoring from scratch"),
 * so the session ends up in whatever directory Tabby happened to pass instead of its saved one.
 * Starting the server with a throwaway detached session first lets the restore finish untouched;
 * the placeholder is removed afterwards. Concurrent callers share one bootstrap.
 */
export function ensureTmuxRestored (command: string, onStatus?: (text: string) => void): Promise<void> {
    if (!inFlight) {
        inFlight = bootstrap(command, onStatus).finally(() => { inFlight = null })
    }
    return inFlight
}
