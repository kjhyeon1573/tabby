import { Injectable, InjectFlags, Injector } from '@angular/core'
import { NewTabParameters, PartialProfile, TranslateService, QuickConnectProfileProvider, ProfileStatus, ProfileHostInfo, TMUX_WORKING_ACTIVITY_TIMEOUT_MS, isTmuxJobCommand, tmuxSessionNameFromArgs } from 'tabby-core'
import { SSHProfileSettingsComponent } from './components/sshProfileSettings.component'
import { SSHTabComponent } from './components/sshTab.component'
import { PasswordStorageService } from './services/passwordStorage.service'
import { SSHAlgorithmType, SSHProfile } from './api'
import { SSHProfileImporter } from './api/importer'
import { defaultAlgorithms } from './algorithms'
import { SSHTmuxStatusService } from './services/sshTmuxStatus.service'

@Injectable({ providedIn: 'root' })
export class SSHProfilesService extends QuickConnectProfileProvider<SSHProfile> {
    id = 'ssh'
    name = 'SSH'
    settingsComponent = SSHProfileSettingsComponent
    configDefaults = {
        options: {
            host: '',
            port: 22,
            user: 'root',
            auth: null,
            password: null,
            privateKeys: [],
            keepaliveInterval: 5000,
            keepaliveCountMax: 10,
            readyTimeout: null,
            x11: false,
            skipBanner: false,
            jumpHost: null,
            agentForward: false,
            warnOnClose: null,
            algorithms: {
                hmac: [] as string[],
                kex: [] as string[],
                cipher: [] as string[],
                serverHostKey: [] as string[],
                compression: [] as string[],
            },
            proxyCommand: null,
            forwardedPorts: [],
            scripts: [],
            socksProxyHost: null,
            socksProxyPort: null,
            httpProxyHost: null,
            httpProxyPort: null,
            reuseSession: true,
            sftpOnly: false,
            input: { backspace: 'backspace' },
            cwd: null,
            rememberCwd: false,
            term: 'xterm-256color',
            tmuxSession: null,
        },
        clearServiceMessagesOnConnect: true,
    }

    constructor (
        private passwordStorage: PasswordStorageService,
        private translate: TranslateService,
        private injector: Injector,
        private tmuxStatus: SSHTmuxStatusService,
    ) {
        super()
        for (const k of Object.values(SSHAlgorithmType)) {
            this.configDefaults.options.algorithms[k] = [...defaultAlgorithms[k]]
            if (k !== SSHAlgorithmType.COMPRESSION) { this.configDefaults.options.algorithms[k].sort() }
        }
    }

    async getBuiltinProfiles (): Promise<PartialProfile<SSHProfile>[]> {
        const importers = this.injector.get<SSHProfileImporter[]>(SSHProfileImporter as any, [], InjectFlags.Optional)
        let imported: PartialProfile<SSHProfile>[] = []
        for (const importer of importers) {
            try {
                imported = imported.concat(await importer.getProfiles())
            } catch (e) {
                console.warn('Could not import SSH profiles:', e)
            }
        }
        return [
            {
                id: `ssh:template`,
                type: 'ssh',
                name: this.translate.instant('SSH connection'),
                icon: 'fas fa-desktop',
                options: {
                    host: '',
                    port: 22,
                    user: 'root',
                },
                isBuiltin: true,
                isTemplate: true,
                weight: -1,
            },
            ...imported.map(p => ({
                ...p,
                isBuiltin: true,
            })),
        ]
    }

    async getNewTabParameters (profile: SSHProfile): Promise<NewTabParameters<SSHTabComponent>> {
        return {
            type: SSHTabComponent,
            inputs: { profile },
        }
    }

    getSuggestedName (profile: SSHProfile): string {
        return `${profile.options.user}@${profile.options.host}:${profile.options.port}`
    }

    getDescription (profile: PartialProfile<SSHProfile>): string {
        return profile.options?.host ?? ''
    }

    deleteProfile (profile: SSHProfile): void {
        this.passwordStorage.deletePassword(profile)
    }

    /**
     * The remote tmux session a profile's tab lives in: the `tmux session` option, or the session
     * named by a login script such as `tmux attach -t NAME` / `tmux new -A -s NAME`
     */
    getTmuxSessionName (profile: PartialProfile<SSHProfile>): string|null {
        const explicit = profile.options?.tmuxSession?.trim()
        if (explicit) {
            return explicit
        }
        for (const script of profile.options?.scripts ?? []) {
            const words = script.send.replace(/\\[nr]/g, ' ').trim().split(/\s+/)
            let i = 0
            while (i < words.length && (words[i] === 'exec' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) {
                i++
            }
            if (words[i]?.replace(/^.*\//, '') === 'tmux') {
                const name = tmuxSessionNameFromArgs(words.slice(i + 1))
                if (name) {
                    return name
                }
            }
        }
        return null
    }

    /** For profiles bound to a remote tmux session: whether it exists on the host and what it is doing */
    async getProfileStatus (profile: PartialProfile<SSHProfile>): Promise<ProfileStatus|null> {
        const session = this.getTmuxSessionName(profile)
        if (session === null) {
            return null
        }
        const host = profile.options?.host ?? ''
        const state = await this.tmuxStatus.getState(profile)
        if (!state) {
            const why = this.tmuxStatus.lastError(profile)
            // the reason goes into the detail too: the sidebar shows it without hovering
            return {
                active: false,
                error: true,
                description: `cannot check tmux session "${session}" on ${host}${why ? `: ${why}` : ''}`,
                detail: why ?? undefined,
                detailShort: why ?? undefined,
            }
        }
        const info = state.sessions.get(session)
        if (!info) {
            return { active: false, description: `tmux session "${session}" is not running on ${host}` }
        }
        const cwd = info.cwd && state.home && (info.cwd === state.home || info.cwd.startsWith(state.home + '/'))
            ? '~' + info.cwd.slice(state.home.length)
            : info.cwd
        return {
            active: true,
            description: `tmux session "${session}" is running on ${host}${info.cwd ? ` in ${info.cwd}` : ''}`,
            detail: cwd || undefined,
            attention: info.attention,
            working: info.working && state.now - info.activityAt < TMUX_WORKING_ACTIVITY_TIMEOUT_MS,
            background: info.background,
            busy: isTmuxJobCommand(info.currentCommand),
        }
    }

    canAttachTmuxSession (profile: PartialProfile<SSHProfile>): boolean {
        return !!profile.options?.host
    }

    withTmuxSession (profile: PartialProfile<SSHProfile>, session: string): PartialProfile<SSHProfile>|null {
        if (!this.canAttachTmuxSession(profile)) {
            return null
        }
        const copy: PartialProfile<SSHProfile> = JSON.parse(JSON.stringify(profile))
        delete copy.id
        copy.options = { ...copy.options, tmuxSession: session }
        return copy
    }

    getHostInfo (profile: PartialProfile<SSHProfile>): ProfileHostInfo|null {
        if (!profile.options?.host) {
            return null
        }
        return {
            host: profile.options.host,
            port: profile.options.port,
            user: profile.options.user,
            privateKeys: profile.options.privateKeys,
        }
    }

    withHost (profile: PartialProfile<SSHProfile>, info: ProfileHostInfo): PartialProfile<SSHProfile>|null {
        if (!profile.options?.host) {
            return null
        }
        const copy: PartialProfile<SSHProfile> = JSON.parse(JSON.stringify(profile))
        delete copy.id
        copy.options = { ...copy.options, host: info.host }
        if (info.port) {
            copy.options.port = info.port
        } else {
            delete copy.options.port
        }
        if (info.user !== undefined) {
            copy.options.user = info.user
        }
        if (info.privateKeys) {
            copy.options.privateKeys = info.privateKeys
        }
        return copy
    }

    async clearProfileAttention (profile: PartialProfile<SSHProfile>): Promise<void> {
        const session = this.getTmuxSessionName(profile)
        if (session !== null) {
            await this.tmuxStatus.clearAttention(profile, session)
        }
    }

    quickConnect (query: string): PartialProfile<SSHProfile> {
        let user: string|undefined = undefined
        let host = query
        let port = 22
        if (host.includes('@')) {
            const parts = host.split(/@/g)
            host = parts[parts.length - 1]
            user = parts.slice(0, parts.length - 1).join('@')
        }
        if (host.includes('[')) {
            port = parseInt(host.split(']')[1].substring(1))
            host = host.split(']')[0].substring(1)
        } else if (host.includes(':')) {
            port = parseInt(host.split(/:/g)[1])
            host = host.split(':')[0]
        }

        return {
            name: query,
            type: 'ssh',
            options: {
                host,
                user,
                port,
            },
        }
    }

    intoQuickConnectString (profile: SSHProfile): string|null {
        let s = profile.options.host
        if (profile.options.user !== 'root') {
            s = `${profile.options.user}@${s}`
        }
        if (profile.options.port !== 22) {
            s = `${s}:${profile.options.port}`
        }
        return s
    }
}
