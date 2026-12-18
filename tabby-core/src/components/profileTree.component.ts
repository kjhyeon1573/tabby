import { AfterViewChecked, Component, ElementRef, HostBinding, HostListener, Input } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import deepClone from 'clone-deep'
import FuzzySearch from 'fuzzy-search'

import { ConfigService } from '../services/config.service'
import { HostWindowService } from '../api/hostWindow'
import { ProfilesService } from '../services/profiles.service'
import { AppService } from '../services/app.service'
import { PlatformService } from '../api/platform'
import { ProfileProvider, ProfileStatus, QuickConnectProfileProvider } from '../api/index'
import { BaseTabComponent } from './baseTab.component'
import { SplitTabComponent } from './splitTab.component'
import { PartialProfileGroup, ProfileGroup, PartialProfile, Profile } from '../index'
import { BaseComponent } from './base.component'
import { TmuxProfilesModalComponent, TmuxProfilesModalResult } from './tmuxProfilesModal.component'
import { CloneGroupModalComponent, CloneGroupModalResult, commonNamePrefix } from './cloneGroupModal.component'
import { ProfileDragItem } from './profileDrag'
import { CdkDrag } from '@angular/cdk/drag-drop'

interface CollapsableProfileGroup extends ProfileGroup {
    collapsed: boolean
    children: PartialProfileGroup<CollapsableProfileGroup>[]
}

/** What the filter box's text would connect to through one quick-connect provider (ssh, serial, telnet, ...) */
interface QuickConnectOption {
    provider: QuickConnectProfileProvider<any>
    profile: PartialProfile<Profile>
    icon: string
}

/** Fallback icons for quick-connect profiles, which come without one */
const QUICK_CONNECT_ICONS: Record<string, string|undefined> = {
    ssh: 'fas fa-desktop',
    serial: 'fas fa-microchip',
    telnet: 'fas fa-network-wired',
}

/** @hidden */
@Component({
    selector: 'profile-tree',
    styleUrls: ['./profileTree.component.scss'],
    templateUrl: './profileTree.component.pug',
})
export class ProfileTreeComponent extends BaseComponent implements AfterViewChecked {
    profileGroups: PartialProfileGroup<ProfileGroup>[] = []
    rootGroups: PartialProfileGroup<ProfileGroup>[] = []

    filteredProfiles: PartialProfile<Profile>[] = []
    @Input() filter = ''
    /** Quick-connect rows offered for the current filter text, most likely provider first */
    quickConnectOptions: QuickConnectOption[] = []

    /** Live status per profile id, filled by ProfileProvider.getProfileStatus (e.g. tmux session exists) */
    profileStatus: Record<string, ProfileStatus|undefined> = {}
    activeProfileColor = 'var(--bs-green)'
    /** Icon colour of a profile whose status could not be checked (host unreachable, query refused) */
    errorProfileColor = 'var(--bs-red)'
    private statusTimer: ReturnType<typeof setInterval>|null = null
    private alignedNamesSignature = ''

    /** Profiles whose icon bounces until their tab is looked at */
    attentionProfiles: Record<string, boolean|undefined> = {}
    /** Profiles whose icon breathes while something is in progress in them */
    workingProfiles: Record<string, boolean|undefined> = {}
    /** Profiles with background work still running, marked with a dot */
    backgroundProfiles: Record<string, boolean|undefined> = {}
    /** When each profile's current foreground program was first seen running */
    private busySince = new Map<string, number>()
    /** Profiles whose long-running program has finished while their tab was not being looked at */
    private finishedRuns = new Set<string>()
    /** A program has to run at least this long for its exit to be worth a bounce */
    private static readonly LONG_RUN_MS = 10000
    /** A job has to run this long before it shows as in progress, so quick commands do not flicker */
    private static readonly WORKING_AFTER_MS = 2000


    panelMinWidth = 200
    panelMaxWidth = 600
    panelInternalWidth: number = parseInt(window.localStorage.profileTreeWidth ?? '300')
    panelStartWidth = this.panelInternalWidth
    panelIsResizing = false
    panelStartX = 0

    constructor (
        private element: ElementRef<HTMLElement>,
        private app: AppService,
        private platform: PlatformService,
        private config: ConfigService,
        private profilesService: ProfilesService,
        private translate: TranslateService,
        private ngbModal: NgbModal,
        private hostWindow: HostWindowService,
    ) {
        super()
    }

    async ngOnInit (): Promise<void> {
        await this.loadTreeItems()
        this.subscribeUntilDestroyed(this.config.changed$, () => this.loadTreeItems())
        // e.g. a serial port appeared or went away
        this.subscribeUntilDestroyed(this.profilesService.builtinProfilesChanged$, () => this.loadTreeItems())
        // tmux creates/destroys its session slightly after the tab appears/disappears, so re-check a few times
        this.subscribeUntilDestroyed(this.app.tabsChanged$, () => {
            for (const delay of [0, 500, 1500]) {
                setTimeout(() => this.refreshProfileStatus(), delay)
            }
        })
        this.statusTimer = setInterval(() => this.refreshProfileStatus(), 1000)
        // looking at a tab (switching to it, or focusing the window on it) stops its bounce right away
        this.subscribeUntilDestroyed(this.app.activeTabChange$, () => this.refreshProfileStatus())
        window.addEventListener('focus', this.onWindowFocus)
        this.app.tabsChanged$.subscribe(() => this.tabStateChanged())
        this.app.activeTabChange$.subscribe(() => this.tabStateChanged())
    }


    private async loadTreeItems (): Promise<void> {
        const profileGroupCollapsed = JSON.parse(window.localStorage.profileGroupCollapsed ?? '{}')
        let groups = await this.profilesService.getProfileGroups({ includeNonUserGroup: true, includeProfiles: true })

        for (const group of groups) {
            if (group.profiles?.length) {
                // remove template profiles
                group.profiles = group.profiles.filter(x => !x.isTemplate)

                // remove blocklisted profiles
                group.profiles = group.profiles.filter(x => x.id && !this.config.store.profileBlacklist.includes(x.id))
            }
        }

        if (!this.config.store.terminal.showBuiltinProfiles) { groups = groups.filter(g => g.id !== 'built-in') }

        groups.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
        groups.sort((a, b) => (a.id === 'built-in' || !a.editable ? 1 : 0) - (b.id === 'built-in' || !b.editable ? 1 : 0))
        groups.sort((a, b) => (a.id === 'ungrouped' ? 0 : 1) - (b.id === 'ungrouped' ? 0 : 1))
        this.profileGroups = groups.map(g => ProfileTreeComponent.intoPartialCollapsableProfileGroup(g, profileGroupCollapsed[g.id] ?? false))
        this.rootGroups = this.profilesService.buildGroupTree(this.profileGroups)
        this.refreshProfileStatus()
    }

    private async editProfile (profile: PartialProfile<Profile>): Promise<void> {
        const { EditProfileModalComponent } = window['nodeRequire']('tabby-settings')
        const modal = this.ngbModal.open(
            EditProfileModalComponent,
            { size: 'lg' },
        )

        const provider = this.profilesService.providerForProfile(profile)
        if (!provider) { throw new Error('Cannot edit a profile without a provider') }

        modal.componentInstance.partialProfile = deepClone({ ...profile })
        modal.componentInstance.profileProvider = provider

        const result = await modal.result.catch(() => null)
        if (!result) { return }

        result.type = provider.id

        await this.profilesService.writeProfile(result)
        await this.config.save()
    }

    private async editProfileGroup (group: PartialProfileGroup<CollapsableProfileGroup>): Promise<void> {
        const { EditProfileGroupModalComponent } = window['nodeRequire']('tabby-settings')

        const modal = this.ngbModal.open(
            EditProfileGroupModalComponent,
            { size: 'lg' },
        )

        modal.componentInstance.group = deepClone(group)
        modal.componentInstance.providers = this.profilesService.getProviders()

        const result: PartialProfileGroup<ProfileGroup & { group: PartialProfileGroup<CollapsableProfileGroup>, provider?: ProfileProvider<Profile> }> | null = await modal.result.catch(() => null)
        if (!result) { return }
        if (!result.group) { return }

        if (result.provider) {
            return this.editProfileGroupDefaults(result.group, result.provider)
        }

        delete result.group.collapsed
        delete result.group.children
        await this.profilesService.writeProfileGroup(result.group)
        await this.config.save()
    }

    private async editProfileGroupDefaults (group: PartialProfileGroup<CollapsableProfileGroup>, provider: ProfileProvider<Profile>): Promise<void> {
        const { EditProfileModalComponent } = window['nodeRequire']('tabby-settings')

        const modal = this.ngbModal.open(
            EditProfileModalComponent,
            { size: 'lg' },
        )
        const model = group.defaults?.[provider.id] ?? {}
        model.type = provider.id
        modal.componentInstance.profile = Object.assign({}, model)
        modal.componentInstance.profileProvider = provider
        modal.componentInstance.defaultsMode = 'group'

        const result = await modal.result.catch(() => null)
        if (result) {
            // Fully replace the config
            for (const k in model) {
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                delete model[k]
            }
            Object.assign(model, result)
            if (!group.defaults) {
                group.defaults = {}
            }
            group.defaults[provider.id] = model
        }
        return this.editProfileGroup(group)
    }

    async profileContextMenu (profile: PartialProfile<Profile>, event: MouseEvent): Promise<void> {
        event.preventDefault()

        const open = this.isStateful(profile) ? this.findOpenTabForProfile(profile) : null
        this.platform.popupContextMenu([
            {
                type: 'normal',
                label: this.translate.instant('Run'),
                click: () => this.launchProfile(profile),
            },
            ...this.isStateful(profile) ? [
                open && !this.app.isHiddenFromTabBar(open.top) ? {
                    type: 'normal' as const,
                    label: this.translate.instant('Hide from tab bar'),
                    click: () => {
                        for (const leaf of open.top instanceof SplitTabComponent ? open.top.getAllTabs() : [open.top]) {
                            leaf.hiddenFromTabBar = true
                        }
                    },
                } : {
                    type: 'normal' as const,
                    label: this.translate.instant('Open in tab bar'),
                    click: () => this.launchProfile(profile, true),
                },
            ] : [],
            {
                type: 'normal',
                label: this.translate.instant('Edit profile'),
                click: () => this.editProfile(profile),
                enabled: !(profile.isBuiltin ?? profile.isTemplate),
            },
            ...this.profilesService.providerForProfile(profile)?.canAttachTmuxSession(profile) ? [
                {
                    type: 'normal' as const,
                    label: this.translate.instant('Add tmux session profiles…'),
                    click: () => this.addTmuxSessionProfiles(profile),
                },
            ] : [],
        ])
    }

    /**
     * Creates one copy of the profile per tmux session (e.g. main, 0-10), each attaching to its
     * session, so a host's sessions appear as a group in the sidebar in one step.
     */
    private async addTmuxSessionProfiles (profile: PartialProfile<Profile>): Promise<void> {
        const provider = this.profilesService.providerForProfile(profile)
        if (!provider?.canAttachTmuxSession(profile)) {
            return
        }
        const modal = this.ngbModal.open(TmuxProfilesModalComponent)
        modal.componentInstance.baseName = profile.name
        modal.componentInstance.namePattern = this.tmuxProfileNamePattern(profile, provider)
        modal.componentInstance.groupName = profile.group ? this.profilesService.resolveProfileGroupName(profile.group) : ''
        const result: TmuxProfilesModalResult|null = await modal.result.catch(() => null)
        if (!result) {
            return
        }

        let groupId: string|undefined = undefined
        if (result.groupName) {
            const existing = this.config.store.groups.find(g => g.name?.toLowerCase() === result.groupName.toLowerCase())
            if (existing) {
                groupId = existing.id
            } else {
                const group: PartialProfileGroup<ProfileGroup> = { id: '', name: result.groupName }
                await this.profilesService.newProfileGroup(group, { genId: true })
                groupId = group.id
            }
        }

        const taken = new Set(this.config.store.profiles.map(p => p.name))
        for (const [i, session] of result.sessions.entries()) {
            const copy = provider.withTmuxSession(profile, session)
            if (!copy) {
                continue
            }
            copy.name = result.namePattern.replace(/\{session\}/g, session)
            if (taken.has(copy.name)) {
                continue // already there, e.g. the profile this was started from
            }
            taken.add(copy.name)
            copy.group = groupId
            delete copy.isBuiltin
            delete copy.isTemplate
            if (result.pinFirst && i === 0) {
                copy.weight = -1
            } else {
                delete copy.weight
            }
            await this.profilesService.newProfile(copy)
        }
        await this.config.save()
    }

    /** "{session}" in place of the profile's own session name, else the name followed by "tmux: {session}" */
    private tmuxProfileNamePattern (profile: PartialProfile<Profile>, provider: ProfileProvider<Profile>): string {
        const own = provider.getTmuxSessionName(profile)
        if (own && profile.name.includes(own)) {
            return profile.name.replace(own, '{session}')
        }
        // "host (.ssh/config)" → "host"
        const base = profile.name.replace(/\s*\([^)]*\)\s*$/, '').trim() || profile.name
        return `${base} tmux: {session}`
    }

    async groupContextMenu (group: PartialProfileGroup<CollapsableProfileGroup>, event: MouseEvent): Promise<void> {
        event.preventDefault()
        this.platform.popupContextMenu([
            {
                type: 'normal',
                label: group.collapsed ? this.translate.instant('Expand group') : this.translate.instant('Collapse group'),
                click: () => this.toggleGroupCollapse(group),
            },
            {
                type: 'normal',
                label: this.translate.instant('Open all in group'),
                click: () => this.profilesService.launchProfiles(this.getGroupProfiles(group)),
                enabled: this.getGroupProfiles(group).some(x => !x.isBuiltin),
            },
            {
                type: 'normal',
                label: this.translate.instant('Edit group'),
                click: () => this.editProfileGroup(group),
                enabled: group.editable,
            },
            ...this.hostProfilesOf(group).length ? [
                {
                    type: 'normal' as const,
                    label: this.translate.instant('Duplicate group for another host…'),
                    click: () => this.cloneGroupForHost(group),
                },
            ] : [],
        ])
    }

    /** Profiles in the group that connect to a host (ssh), i.e. that withHost can re-point */
    private hostProfilesOf (group: PartialProfileGroup<CollapsableProfileGroup>): PartialProfile<Profile>[] {
        return (group.profiles ?? []).filter(p => !!this.profilesService.providerForProfile(p)?.getHostInfo(p))
    }

    /**
     * Copies every host profile of a group (e.g. the per-tmux-session profiles of one machine) into a
     * new group pointed at another host, so a second machine is set up in one step.
     */
    private async cloneGroupForHost (group: PartialProfileGroup<CollapsableProfileGroup>): Promise<void> {
        const sources = this.hostProfilesOf(group)
        if (!sources.length) {
            return
        }
        const info = this.profilesService.providerForProfile(sources[0])!.getHostInfo(sources[0])!
        const modal = this.ngbModal.open(CloneGroupModalComponent)
        const instance: CloneGroupModalComponent = modal.componentInstance
        instance.sourceGroupName = group.name
        instance.sourceNames = sources.map(p => p.name)
        instance.groupName = ''
        instance.host = ''
        instance.port = info.port ?? null
        instance.user = info.user ?? ''
        instance.privateKey = info.privateKeys?.[0] ?? ''
        instance.namePrefix = sources.length > 1 ? commonNamePrefix(sources.map(p => p.name)) : ''
        instance.newNamePrefix = instance.namePrefix
        instance.icon = sources[0].icon ?? ''
        instance.color = sources[0].color ?? ''
        const result: CloneGroupModalResult|null = await modal.result.catch(() => null)
        if (!result) {
            return
        }

        const existing = this.config.store.groups.find(g => g.name?.toLowerCase() === result.groupName.toLowerCase())
        let groupId: string = existing?.id ?? ''
        if (!existing) {
            const newGroup: PartialProfileGroup<ProfileGroup> = { id: '', name: result.groupName }
            if (group.icon) {
                newGroup.icon = group.icon
            }
            if (group.color) {
                newGroup.color = group.color
            }
            await this.profilesService.newProfileGroup(newGroup, { genId: true })
            groupId = newGroup.id
        }

        const taken = new Set(this.config.store.profiles.map(p => p.name))
        for (const source of sources) {
            const copy = this.profilesService.providerForProfile(source)?.withHost(source, result.hostInfo)
            if (!copy) {
                continue
            }
            copy.name = result.namePrefix && source.name.startsWith(result.namePrefix)
                ? result.newNamePrefix + source.name.slice(result.namePrefix.length)
                : source.name
            if (taken.has(copy.name)) {
                continue
            }
            taken.add(copy.name)
            copy.group = groupId
            if (result.icon) {
                copy.icon = result.icon
            }
            if (result.color) {
                copy.color = result.color
            }
            delete copy.isBuiltin
            delete copy.isTemplate
            await this.profilesService.newProfile(copy)
        }
        await this.config.save()
    }

    private getGroupProfiles (group: PartialProfileGroup<CollapsableProfileGroup>): PartialProfile<Profile>[] {
        return [
            ...(group.profiles ?? []),
            ...(group.children ?? []).flatMap(child => this.getGroupProfiles(child)),
        ]
    }

    private async tabStateChanged (): Promise<void> {
        // TODO: show active tab in the side panel with eye icon
    }

    ngAfterViewChecked (): void {
        this.alignDetailColumns()
    }

    /**
     * Gives every profile name in a group the width of the group's longest name, so the
     * path / host labels beside them line up in a column.
     */
    private alignDetailColumns (): void {
        const rows = Array.from(this.element.nativeElement.querySelectorAll<HTMLElement>('.tree-item'))
        const signature = rows.map(row => row.classList.contains('profile-item') ? row.querySelector('.profile-name')?.textContent ?? '' : '|').join('\n')
        if (signature === this.alignedNamesSignature) {
            return
        }
        this.alignedNamesSignature = signature

        let run: HTMLElement[] = []
        const flush = () => {
            for (const name of run) {
                name.style.minWidth = ''
            }
            const widest = Math.max(0, ...run.map(name => name.getBoundingClientRect().width))
            for (const name of run) {
                name.style.minWidth = `${Math.ceil(widest)}px`
            }
            run = []
        }
        for (const row of rows) {
            const name = row.classList.contains('profile-item') ? row.querySelector<HTMLElement>('.profile-name') : null
            if (name) {
                run.push(name)
            } else {
                flush()
            }
        }
        flush()
    }

    ngOnDestroy (): void {
        if (this.statusTimer) {
            clearInterval(this.statusTimer)
            this.statusTimer = null
        }
        window.removeEventListener('focus', this.onWindowFocus)
        super.ngOnDestroy()
    }

    /**
     * Stateful profiles (e.g. a named tmux session) get a single tab: focus it if it is already
     * open. Their tabs stay out of the tab bar unless `showInTabBar` asks for one there.
     */
    async launchProfile<P extends Profile> (profile: PartialProfile<P>, showInTabBar = false): Promise<void> {
        const stateful = this.isStateful(profile)
        if (stateful) {
            const existing = this.findOpenTabForProfile(profile)
            if (existing) {
                if (showInTabBar) {
                    existing.tab.hiddenFromTabBar = false
                }
                this.app.selectTab(existing.top)
                if (existing.top instanceof SplitTabComponent) {
                    existing.top.focus(existing.tab)
                }
                return
            }
        }
        const unsubscribe = stateful ? this.markNextTab(!showInTabBar) : null
        try {
            await this.profilesService.launchProfile(profile)
        } finally {
            unsubscribe?.()
        }
    }

    /** Sets hiddenFromTabBar on the tab the launch is about to open, before the tab bar renders it */
    private markNextTab (hidden: boolean): () => void {
        const known = new Set(this.app.tabs)
        const subscription = this.app.tabOpened$.subscribe(tab => {
            if (!known.has(tab)) {
                for (const leaf of tab instanceof SplitTabComponent ? tab.getAllTabs() : [tab]) {
                    leaf.hiddenFromTabBar = hidden
                }
                subscription.unsubscribe()
            }
        })
        return () => {
            subscription.unsubscribe()
        }
    }

    /** Whether a tab (or split pane) running this profile is open */
    hasOpenTab (profile: PartialProfile<Profile>): boolean {
        return !!this.findOpenTabForProfile(profile)
    }

    /**
     * Closes the profile's open tab from the sidebar (serial ports, tools such as airoha). The
     * usual "process still running" check applies; a pane inside a split closes only that pane.
     */
    async closeProfileTab (profile: PartialProfile<Profile>): Promise<void> {
        const open = this.findOpenTabForProfile(profile)
        if (!open) {
            return
        }
        if (open.top === open.tab) {
            await this.app.closeTab(open.top, true)
            return
        }
        if (await open.tab.canClose()) {
            open.tab.destroy()
        }
    }

    isStateful (profile: PartialProfile<Profile>): boolean {
        return !!profile.id && !!this.profileStatus[profile.id]
    }

    /** Whether the profile's open tab is the one being shown (its focused pane, for a split) */
    isActiveProfile (profile: PartialProfile<Profile>): boolean {
        const top = this.app.activeTab
        const tab = top instanceof SplitTabComponent ? top.getFocusedTab() : top
        // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
        return !!profile.id && (tab as any)?.profile?.id === profile.id
    }

    /** Tabs of stateful profiles that nobody placed yet (opened elsewhere, or restored) leave the tab bar */
    private hideUndecidedStatefulTabs (): void {
        for (const top of this.app.tabs) {
            for (const tab of top instanceof SplitTabComponent ? top.getAllTabs() : [top]) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
                const id = (tab as any).profile?.id
                if (tab.hiddenFromTabBar === null && id && this.profileStatus[id]) {
                    tab.hiddenFromTabBar = true
                }
            }
        }
    }

    onProfileRowEnter (event: MouseEvent): void {
        this.setRowHovered(event.currentTarget as HTMLElement, true)
    }

    onProfileRowLeave (event: MouseEvent): void {
        this.setRowHovered(event.currentTarget as HTMLElement, false)
    }

    /**
     * Moves the path label between its inline slot and the second line. The label itself is
     * FLIP-animated; a quad behind it follows with kitty's cursor-trail corner dynamics so the
     * move reads as a stretch from the old position to the new one rather than a swap.
     */
    private setRowHovered (row: HTMLElement, hovered: boolean): void {
        const detail = row.querySelector<HTMLElement>('.profile-detail')
        if (!detail) {
            row.classList.toggle('hovered', hovered)
            return
        }
        this.stopMarquee(detail)
        detail.getAnimations().forEach(a => a.cancel())

        const rowBefore = row.getBoundingClientRect()
        const first = detail.getBoundingClientRect()
        row.style.height = ''
        row.classList.toggle('hovered', hovered)
        const rowAfter = row.getBoundingClientRect()
        const last = detail.getBoundingClientRect()

        // row height
        if (Math.abs(rowBefore.height - rowAfter.height) > 0.5) {
            row.style.transition = 'none'
            row.style.height = `${rowBefore.height}px`
            void row.offsetHeight
            row.style.transition = 'height .24s cubic-bezier(.2, .8, .2, 1)'
            row.style.height = `${rowAfter.height}px`
            setTimeout(() => {
                if (row.classList.contains('hovered') === hovered) {
                    row.style.height = ''
                    row.style.transition = ''
                }
            }, 260)
        }

        // label: start where it was, ease into the new slot
        detail.animate([
            { transform: `translate(${first.left - last.left}px, ${first.top - last.top}px)` },
            { transform: 'none' },
        ], { duration: 260, easing: 'cubic-bezier(.2, .8, .2, 1)' })

        const rel = (r: DOMRect) => ({ x: r.left - rowAfter.left, y: r.top - rowAfter.top, w: r.width, h: r.height })
        this.runDetailTrail(row, rel(first), rel(last))

        if (hovered) {
            setTimeout(() => {
                if (row.classList.contains('hovered')) {
                    this.startMarquee(detail)
                }
            }, 300)
        }
    }

    private detailTrails = new WeakMap<HTMLElement, number>()

    private runDetailTrail (row: HTMLElement, from: { x: number, y: number, w: number, h: number }, to: { x: number, y: number, w: number, h: number }): void {
        let layer = row.querySelector<HTMLElement>('.detail-trail')
        if (!layer) {
            layer = document.createElement('div')
            layer.className = 'detail-trail'
            row.appendChild(layer)
        }
        const running = this.detailTrails.get(row)
        if (running) {
            cancelAnimationFrame(running)
        }

        // corners: top-right, bottom-right, bottom-left, top-left (same order as kitty)
        const cx = [from.x + from.w, from.x + from.w, from.x, from.x]
        const cy = [from.y, from.y + from.h, from.y + from.h, from.y]
        const tx = [to.x + to.w, to.x + to.w, to.x, to.x]
        const ty = [to.y, to.y + to.h, to.y + to.h, to.y]
        const centerX = to.x + to.w / 2
        const centerY = to.y + to.h / 2
        const diag2 = Math.hypot(to.w, to.h) / 2 || 1
        const decayFast = 0.08
        const decaySlow = 0.32
        let lastTime = performance.now()
        layer.style.display = 'block'

        const step = (now: number) => {
            const dt = Math.min(1 / 30, (now - lastTime) / 1000)
            lastTime = now
            const dx: number[] = []
            const dy: number[] = []
            const dot: number[] = []
            let minDot = Infinity
            let maxDot = -Infinity
            for (let i = 0; i < 4; i++) {
                dx[i] = tx[i] - cx[i]
                dy[i] = ty[i] - cy[i]
                const n = Math.hypot(dx[i], dy[i])
                dot[i] = n < 1e-6 ? 0 : (dx[i] * (tx[i] - centerX) + dy[i] * (ty[i] - centerY)) / diag2 / n
                minDot = Math.min(minDot, dot[i])
                maxDot = Math.max(maxDot, dot[i])
            }
            let settled = true
            for (let i = 0; i < 4; i++) {
                if (Math.abs(dx[i]) < 0.5 && Math.abs(dy[i]) < 0.5) {
                    cx[i] = tx[i]
                    cy[i] = ty[i]
                    continue
                }
                settled = false
                const decay = maxDot - minDot < 1e-6 ? decaySlow : decaySlow + (decayFast - decaySlow) * (dot[i] - minDot) / (maxDot - minDot)
                const s = 1 - Math.pow(2, -10 * dt / decay)
                cx[i] += dx[i] * s
                cy[i] += dy[i] * s
            }
            layer!.style.clipPath = `polygon(${cx[0]}px ${cy[0]}px, ${cx[1]}px ${cy[1]}px, ${cx[2]}px ${cy[2]}px, ${cx[3]}px ${cy[3]}px)`
            if (settled) {
                layer!.style.display = 'none'
                this.detailTrails.delete(row)
            } else {
                this.detailTrails.set(row, requestAnimationFrame(step))
            }
        }
        this.detailTrails.set(row, requestAnimationFrame(step))
    }

    /** Scrolls the full path when it does not fit the row */
    private startMarquee (detail: HTMLElement): void {
        const track = detail.querySelector<HTMLElement>('.detail-track')
        if (!track) {
            return
        }
        const overflow = track.scrollWidth - detail.clientWidth
        if (overflow > 2) {
            detail.style.setProperty('--marquee-distance', `${-(overflow + 8)}px`)
            detail.style.setProperty('--marquee-duration', `${Math.max(5, overflow / 22 + 3).toFixed(1)}s`)
            detail.classList.add('marquee')
        }
    }

    private stopMarquee (detail: HTMLElement): void {
        detail.classList.remove('marquee')
        detail.style.removeProperty('--marquee-distance')
        detail.style.removeProperty('--marquee-duration')
    }

    /**
     * [prefix, short, suffix] for a profile's detail text: only `short` is shown while idle
     * (status.detailShort, or the last path segment), the whole string while hovered.
     */
    detailParts (profileID: string|undefined): [string, string, string]|null {
        const status = profileID ? this.profileStatus[profileID] : undefined
        const detail = status?.detail
        if (!detail) {
            return null
        }
        let short = status.detailShort
        if (short === undefined) {
            // Windows paths (psmux panes) are separated by backslashes
            const idx = Math.max(detail.lastIndexOf('/'), detail.lastIndexOf('\\'))
            short = idx < 0 || idx === detail.length - 1 ? detail : detail.slice(idx + 1)
        }
        const at = detail.indexOf(short)
        if (!short || at < 0) {
            return ['', detail, '']
        }
        return [detail.slice(0, at), short, detail.slice(at + short.length)]
    }

    private findOpenTabForProfile (profile: PartialProfile<Profile>): { top: BaseTabComponent, tab: BaseTabComponent }|null {
        for (const top of this.app.tabs) {
            const leaves = top instanceof SplitTabComponent ? top.getAllTabs() : [top]
            for (const tab of leaves) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
                const tabProfileID = (tab as any).profile?.id
                if (tabProfileID && tabProfileID === profile.id) {
                    return { top, tab }
                }
            }
        }
        return null
    }

    private async refreshProfileStatus (): Promise<void> {
        const next: Record<string, ProfileStatus|undefined> = {}
        const profiles = this.profileGroups.flatMap(g => g.profiles ?? [])
        await Promise.all(profiles.map(async profile => {
            if (!profile.id) {
                return
            }
            const provider = this.profilesService.providerForProfile(profile)
            const status = await provider?.getProfileStatus(profile).catch(() => null)
            if (status) {
                next[profile.id] = status
            }
        }))
        this.profileStatus = next
        this.hideUndecidedStatefulTabs()
        this.updateAttention(profiles, next)
    }

    private onWindowFocus = () => this.refreshProfileStatus()

    /**
     * A profile asks for attention when its session flagged itself (status.attention, e.g. a
     * Claude Code hook after a reply) or when a program that ran for LONG_RUN_MS returned to the
     * shell. Both are dropped once the profile's tab is visible in the focused window.
     */
    private updateAttention (profiles: PartialProfile<Profile>[], statuses: Record<string, ProfileStatus|undefined>): void {
        const now = Date.now()
        const viewed = this.viewedProfileIDs()
        const attention: Record<string, boolean> = {}
        const working: Record<string, boolean> = {}
        const background: Record<string, boolean> = {}
        for (const profile of profiles) {
            const id = profile.id
            if (!id) {
                continue
            }
            const status = statuses[id]
            if (!status?.active) {
                this.busySince.delete(id)
                this.finishedRuns.delete(id)
                continue
            }

            const since = this.busySince.get(id)
            if (status.busy) {
                this.busySince.set(id, since ?? now)
                if (now - (since ?? now) >= ProfileTreeComponent.WORKING_AFTER_MS) {
                    working[id] = true
                }
            } else if (since !== undefined) {
                this.busySince.delete(id)
                if (now - since >= ProfileTreeComponent.LONG_RUN_MS) {
                    this.finishedRuns.add(id)
                }
            }

            if (status.working) {
                working[id] = true
            }
            if (status.background) {
                background[id] = true
            }

            if (viewed.has(id)) {
                this.finishedRuns.delete(id)
                if (status.attention) {
                    status.attention = false
                    this.profilesService.providerForProfile(profile)?.clearProfileAttention(profile).catch(() => null)
                }
                continue
            }
            if (!!status.attention || this.finishedRuns.has(id)) {
                attention[id] = true
            }
        }
        const newlyAsking = Object.keys(attention).some(id => !this.attentionProfiles[id])
        this.attentionProfiles = attention
        this.workingProfiles = working
        this.backgroundProfiles = background
        if (newlyAsking) {
            this.bounceDock()
        }
    }

    /** Mirrors a new sidebar bounce on the Dock / taskbar while another app is in front */
    private bounceDock (): void {
        const mode: 'off'|'once'|'untilFocused' = this.config.store.terminal?.attentionDockBounce ?? 'off'
        if (mode === 'off' || document.hasFocus()) {
            return
        }
        this.hostWindow.requestAttention(mode === 'untilFocused')
    }

    /** Ids of the profiles whose tabs are on screen in the focused window */
    private viewedProfileIDs (): Set<string> {
        const ids = new Set<string>()
        const top = this.app.activeTab
        if (!top || !document.hasFocus()) {
            return ids
        }
        for (const tab of top instanceof SplitTabComponent ? top.getAllTabs() : [top]) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
            const id = (tab as any).profile?.id
            if (id) {
                ids.add(id)
            }
        }
        return ids
    }

    private dragItems = new Map<string, ProfileDragItem>()

    /** Stable per-profile payload for cdkDrag, so change detection does not hand CDK a new object each tick */
    dragItemFor (profile: PartialProfile<Profile>): ProfileDragItem {
        const key = profile.id ?? profile.name
        let item = this.dragItems.get(key)
        if (!item || item.profile !== profile) {
            item = new ProfileDragItem(profile)
            this.dragItems.set(key, item)
        }
        return item
    }

    /** The sidebar list only takes its own profiles back; tabs cannot be dropped into it */
    acceptsProfileDrags = (drag: CdkDrag): boolean => drag.data instanceof ProfileDragItem

    onProfileDragStart (profile: PartialProfile<Profile>): void {
        this.app.emitTabDragStarted(this.dragItemFor(profile))
    }

    onProfileDragEnd (): void {
        setTimeout(() => this.app.emitTabDragEnded())
    }

    /** A collapsed group bounces when any profile inside it does */
    groupHasAttention (group: PartialProfileGroup<CollapsableProfileGroup>): boolean {
        return this.collapsedGroupHas(group, this.attentionProfiles)
    }

    /** ...and breathes when any profile inside it is working (and none bounces) */
    groupIsWorking (group: PartialProfileGroup<CollapsableProfileGroup>): boolean {
        return !this.groupHasAttention(group) && this.collapsedGroupHas(group, this.workingProfiles)
    }

    /** ...and carries the dot when any profile inside it has background work running */
    groupHasBackground (group: PartialProfileGroup<CollapsableProfileGroup>): boolean {
        return this.collapsedGroupHas(group, this.backgroundProfiles)
    }

    private collapsedGroupHas (group: PartialProfileGroup<CollapsableProfileGroup>, flags: Record<string, boolean|undefined>): boolean {
        if (!group.collapsed) {
            return false
        }
        const visit = (g: PartialProfileGroup<CollapsableProfileGroup>): boolean => {
            if ((g.profiles ?? []).some(p => !!p.id && !!flags[p.id])) {
                return true
            }
            return (g.children ?? []).some(visit)
        }
        return visit(group)
    }

    async onFilterChange (): Promise<void> {
        try {
            const q = this.filter.trim().toLowerCase()
            this.quickConnectOptions = this.buildQuickConnectOptions(this.filter.trim())

            if (q.length === 0) {
                this.rootGroups = this.profilesService.buildGroupTree(this.profileGroups)
                return
            }

            const profiles = await this.profilesService.getProfiles({
                includeBuiltin: this.config.store.terminal.showBuiltinProfiles,
                clone: true,
            })

            const matches = new FuzzySearch(
                profiles.filter(p => !p.isTemplate && p.id && !this.config.store.profileBlacklist.includes(p.id)),
                ['name', 'description'],
                { sort: false },
            ).search(q)

            this.rootGroups = [
                {
                    id: 'search',
                    editable: false,
                    name: this.translate.instant('Filter results'),
                    icon: 'fas fa-magnifying-glass',
                    profiles: matches,
                },
            ]
        } catch (error) {
            console.error('Error occurred during search:', error)
        }
    }

    ////// QUICK CONNECT //////

    /**
     * Every quick-connect provider that can parse the query gets a row; the one the text looks
     * meant for (a device path -> serial, a telnet:// URL -> telnet, ...) goes first, then the
     * configured default provider.
     */
    private buildQuickConnectOptions (query: string): QuickConnectOption[] {
        if (!query) {
            return []
        }
        const likely = this.guessQuickConnectProvider(query)
        const options: QuickConnectOption[] = []
        for (const provider of this.profilesService.getProviders()) {
            if (!(provider instanceof QuickConnectProfileProvider)) {
                continue
            }
            let profile: PartialProfile<Profile>|null = null
            try {
                profile = provider.quickConnect(query)
            } catch {
                continue
            }
            if (!profile) {
                continue
            }
            options.push({
                provider,
                profile,
                icon: profile.icon ?? QUICK_CONNECT_ICONS[provider.id] ?? 'fas fa-arrow-right',
            })
        }
        const rank = (o: QuickConnectOption) => o.provider.id === likely ? 0 : o.provider.id === this.config.store.defaultQuickConnectProvider ? 1 : 2
        return options.sort((a, b) => rank(a) - rank(b))
    }

    private guessQuickConnectProvider (query: string): string|null {
        if (/^(\/dev\/|COM\d+)/i.test(query)) {
            return 'serial'
        }
        const m = /^([a-z]+):\/\//i.exec(query)
        return m ? m[1].toLowerCase() : null
    }

    launchQuickConnect (option: QuickConnectOption): void {
        this.profilesService.openNewTabForProfile(deepClone(option.profile))
    }

    /** Keeps the quick-connect target as a sidebar profile so it can be reopened from the tree */
    async saveQuickConnect (option: QuickConnectOption): Promise<void> {
        const profile: PartialProfile<Profile> = deepClone(option.profile)
        profile.icon = option.icon
        await this.profilesService.newProfile(profile)
        await this.config.save()
        this.filter = ''
        await this.onFilterChange()
    }

    /** Enter opens the first filter match, or connects to the typed address when nothing matches */
    onFilterEnter (): void {
        const match = this.rootGroups[0]?.profiles?.[0]
        if (match) {
            this.launchProfile(match)
        } else if (this.quickConnectOptions.length) {
            this.launchQuickConnect(this.quickConnectOptions[0])
        }
    }

    ////// RESIZING //////
    startResize (event: MouseEvent): void {
        this.panelIsResizing = true
        this.panelStartX = event.clientX
        this.panelStartWidth = this.panelWidth
        event.preventDefault()
    }

    @HostListener('document:mousemove', ['$event'])
    onMouseMove (event: MouseEvent): void {
        if (!this.panelIsResizing) { return }
        const delta = event.clientX - this.panelStartX
        const width = Math.min(Math.max(this.panelMinWidth, this.panelStartWidth + delta), this.panelMaxWidth)
        this.panelWidth = width
        window.localStorage.profileTreeWidth = width
    }

    @HostListener('document:mouseup')
    stopResize (): boolean {
        this.panelIsResizing = false
        return true
    }

    @HostBinding('style.width.px')
    get panelWidth (): number {
        return this.panelInternalWidth
    }

    set panelWidth (value: number) {
        this.panelInternalWidth = value
    }

    ////// GROUP COLLAPSING //////
    toggleGroupCollapse (group: PartialProfileGroup<CollapsableProfileGroup>): void {
        group.collapsed = !group.collapsed
        this.saveProfileGroupCollapse(group)
    }

    private saveProfileGroupCollapse (group: PartialProfileGroup<CollapsableProfileGroup>): void {
        const profileGroupCollapsed = JSON.parse(window.localStorage.profileGroupCollapsed ?? '{}')
        profileGroupCollapsed[group.id] = group.collapsed
        window.localStorage.profileGroupCollapsed = JSON.stringify(profileGroupCollapsed)
    }

    private static intoPartialCollapsableProfileGroup (group: PartialProfileGroup<ProfileGroup>, collapsed: boolean): PartialProfileGroup<CollapsableProfileGroup> {
        const collapsableGroup = {
            ...group,
            collapsed,
        }
        return collapsableGroup
    }

}
