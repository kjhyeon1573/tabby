/* eslint-disable @typescript-eslint/no-type-alias */
/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-empty-function */
import { Observable } from 'rxjs'
import { BaseTabComponent } from '../components/baseTab.component'
import { NewTabParameters } from '../services/tabs.service'
import { FullyDefined } from '../services/config.service'

export interface Profile {
    id: string
    type: string
    name: string
    group: string
    options: any

    icon: string | null
    color: string | null
    disableDynamicTitle: boolean
    behaviorOnSessionEnd: 'auto'|'keep'|'reconnect'|'close'
    /** Switch the keyboard to the Latin input source whenever this profile's tab takes focus (macOS) */
    latinInputOnFocus: boolean

    weight: number
    isBuiltin: boolean
    isTemplate: boolean
}

export interface ConnectableProfile extends Profile {
    clearServiceMessagesOnConnect: boolean
}

export type PartialProfile<T extends Profile> = Omit<Omit<Omit<{
    [K in keyof T]?: T[K]
}, 'options'>, 'type'>, 'name'> & {
    type: string
    name: string
    options?: {
        [K in keyof T['options']]?: T['options'][K]
    }
}

export interface ProfileGroup {
    id: string
    parentGroupId?: string
    icon?: string
    color?: string
    name: string
    profiles: PartialProfile<Profile>[]
    defaults: any
    editable: boolean
}

export type PartialProfileGroup<T extends ProfileGroup> = Omit<Omit<{
    [K in keyof T]?: T[K]
}, 'id'>, 'name'> & {
    id: string
    name: string
}

export interface ProfileSettingsComponent<P extends Profile, PP extends ProfileProvider<P>> {
    profile: FullyDefined<P>
    save?: () => void
}

/** Live state of a profile shown in the profile sidebar (e.g. whether its tmux session exists) */
/** The remote endpoint a connectable profile talks to, for copying a profile onto another host */
export interface ProfileHostInfo {
    host: string
    port?: number
    user?: string
    privateKeys?: string[]
}

export interface ProfileStatus {
    active: boolean
    description?: string
    /** Secondary text shown under the profile name while hovered, e.g. the session's current directory or ssh command */
    detail?: string
    /** Compact form of `detail` shown beside the name when idle (defaults to the last path segment of `detail`) */
    detailShort?: string
    /** Something in the session asked to be looked at (e.g. a Claude Code hook after a reply finished) */
    attention?: boolean
    /** A job (not the shell or an interactive program) runs in the foreground; the sidebar flags the profile when a long run ends */
    busy?: boolean
    /** Something reports that it is working in the session (e.g. Claude Code between a prompt and its reply) */
    working?: boolean
    /** Background work started in the session is still running (e.g. Claude Code's background shells or agents) */
    background?: boolean
    /** The state could not be determined (e.g. the host is unreachable); the sidebar shows the profile in red */
    error?: boolean
}

export abstract class ProfileProvider<P extends Profile> {
    id: string
    name: string
    settingsComponent?: new (...args: any[]) => ProfileSettingsComponent<P, ProfileProvider<P>>
    configDefaults: Pick<Profile, 'options'>

    /**
     * Emits when the built-in profiles changed without a config change (e.g. a serial port was
     * plugged in), so lists such as the profile sidebar load them again
     */
    builtinProfilesChanged$?: Observable<void>

    abstract getBuiltinProfiles (): Promise<PartialProfile<P>[]>

    abstract getNewTabParameters (profile: P): Promise<NewTabParameters<BaseTabComponent>>

    getSuggestedName (profile: PartialProfile<P>): string|null {
        return null
    }

    abstract getDescription (profile: PartialProfile<P>): string

    /**
     * Optional live status for the profile sidebar.
     * Return null when the profile has no notion of a persistent state.
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    async getProfileStatus (_profile: PartialProfile<P>): Promise<ProfileStatus|null> {
        return null
    }

    /** Clears a ProfileStatus.attention request once the user has looked at the profile's tab */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    async clearProfileAttention (_profile: PartialProfile<P>): Promise<void> { }

    /** The tmux session this profile attaches to (locally or on its host), or null */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    getTmuxSessionName (_profile: PartialProfile<P>): string|null {
        return null
    }

    /** Whether withTmuxSession can derive session profiles from this one */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    canAttachTmuxSession (_profile: PartialProfile<P>): boolean {
        return false
    }

    /**
     * A copy of the profile (without id) that attaches to the named tmux session, or null.
     * The sidebar uses it to create one profile per session of a host in a single step.
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    withTmuxSession (_profile: PartialProfile<P>, _session: string): PartialProfile<P>|null {
        return null
    }

    /** The host this profile connects to, or null for profiles without one (local shells, serial ports) */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    getHostInfo (_profile: PartialProfile<P>): ProfileHostInfo|null {
        return null
    }

    /**
     * A copy of the profile (without id) pointed at another host, everything else kept.
     * The sidebar uses it to duplicate a whole group of profiles for a second machine.
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    withHost (_profile: PartialProfile<P>, _info: ProfileHostInfo): PartialProfile<P>|null {
        return null
    }

    deleteProfile (profile: P): void { }
}

export abstract class ConnectableProfileProvider<P extends ConnectableProfile> extends ProfileProvider<P> {}

export abstract class QuickConnectProfileProvider<P extends ConnectableProfile> extends ConnectableProfileProvider<P> {

    abstract quickConnect (query: string): PartialProfile<P>|null

    abstract intoQuickConnectString (profile: P): string|null

}
