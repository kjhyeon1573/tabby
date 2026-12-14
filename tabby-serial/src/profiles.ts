import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import slugify from 'slugify'
import deepClone from 'clone-deep'
import { Injectable, Injector } from '@angular/core'
import { execFile } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { Observable, Subject } from 'rxjs'
import { NewTabParameters, PartialProfile, SelectorService, HostAppService, Platform, TranslateService, QuickConnectProfileProvider, ConfigService, Profile, ProfileStatus, ProfilesService, BaseTabComponent, NotificationsService } from 'tabby-core'
import { SerialProfileSettingsComponent } from './components/serialProfileSettings.component'
import { SerialTabComponent } from './components/serialTab.component'
import { SerialService } from './services/serial.service'
import { expandHome, serialLogFileName } from './sessionLog'
import { FTDI_GROUP_NAME, FTDI_VENDOR_ID, SerialPortInfo, SerialProfile } from './api'

@Injectable({ providedIn: 'root' })
export class SerialProfilesService extends QuickConnectProfileProvider<SerialProfile> {
    id = 'serial'
    name = _('Serial')
    settingsComponent = SerialProfileSettingsComponent
    configDefaults = {
        options: {
            port: null,
            baudrate: null,
            databits: 8,
            stopbits: 1,
            parity: 'none',
            rtscts: false,
            xon: false,
            xoff: false,
            xany: false,
            inputMode: null,
            outputMode: null,
            inputNewlines: null,
            outputNewlines: null,
            scripts: [],
            slowSend: false,
            input: { backspace: 'backspace' },
        },
        clearServiceMessagesOnConnect: false,
    }

    /** Ports are looked at this often so plugged-in boards show up in the sidebar */
    private static readonly PORT_POLL_MS = 2000

    private portsChanged = new Subject<void>()
    private lastPortKey: string|null = null
    /** tmux session name -> port, for FTDI ports seen on the last poll */
    private tmuxPorts = new Map<string, string>()

    builtinProfilesChanged$: Observable<void> = this.portsChanged

    constructor (
        private selector: SelectorService,
        private serial: SerialService,
        private hostApp: HostAppService,
        private translate: TranslateService,
        private config: ConfigService,
        private injector: Injector,
        private notifications: NotificationsService,
    ) {
        super()
        if (this.hostApp.platform !== Platform.Web) {
            setInterval(() => this.pollPorts(), SerialProfilesService.PORT_POLL_MS)
        }
    }

    /** Announces new built-in profiles when a port appears or goes away */
    private async pollPorts (): Promise<void> {
        const ports = await this.serial.listPorts()
        const key = ports.map(p => p.name).sort().join('\n')
        if (this.lastPortKey !== null && key !== this.lastPortKey) {
            this.portsChanged.next()
        }
        this.lastPortKey = key

        // an unplugged board's tmux session goes too (its terminal normally exits by itself)
        const present = new Map(ports.filter(p => SerialProfilesService.isFTDI(p)).map(p => [SerialProfilesService.tmuxSessionFor(p), p.name]))
        for (const [session] of this.tmuxPorts) {
            if (!present.has(session)) {
                execFile(this.tmuxBinary(), ['kill-session', '-t', `=${session}`], () => null)
            }
        }
        this.tmuxPorts = present
    }

    /** tmux session an FTDI port runs in: ftdi-<chip serial number> */
    private static tmuxSessionFor (port: SerialPortInfo): string {
        return `ftdi-${(port.serialNumber ?? port.name.replace(/^.*\//, '')).replace(/[^A-Za-z0-9_-]+/g, '_')}`
    }

    private tmuxBinary (): string {
        return ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find(x => fs.existsSync(x)) ?? 'tmux'
    }

    private static shellQuote (s: string): string {
        return `'${s.replace(/'/g, '\'\\\'\'')}'`
    }

    /** The local tmux profile an FTDI profile runs as; `command` starts the session when it is not running */
    private tmuxProfileFor (profile: PartialProfile<SerialProfile>, command?: string): PartialProfile<Profile> {
        const session = profile.options!.tmuxSession!
        return {
            id: profile.id,
            type: 'local',
            name: profile.name,
            icon: profile.icon,
            options: {
                command: this.tmuxBinary(),
                args: ['new-session', '-A', '-s', session, ...command ? [command] : []],
            },
        } as PartialProfile<Profile>
    }

    private get profiles (): ProfilesService {
        return this.injector.get(ProfilesService)
    }

    private localProvider () {
        return this.profiles.getProviders().find(x => x.id === 'local') ?? null
    }

    /** FTDI profiles in tmux report their session like local tmux profiles, so the sidebar keeps them as stateful rows */
    async getProfileStatus (profile: PartialProfile<SerialProfile>): Promise<ProfileStatus|null> {
        if (!profile.options?.tmuxSession) {
            return null
        }
        return this.localProvider()?.getProfileStatus(this.tmuxProfileFor(profile)) ?? null
    }

    private static isFTDI (port: SerialPortInfo): boolean {
        return port.vendorId === FTDI_VENDOR_ID
    }

    async getBuiltinProfiles (): Promise<SerialProfile[]> {
        if (this.hostApp.platform === Platform.Web) {
            return [
                {
                    id: `serial:web`,
                    type: 'serial',
                    name: this.translate.instant('Serial connection'),
                    icon: 'fas fa-microchip',
                    isBuiltin: true,
                } as SerialProfile,
            ]
        }

        return [
            {
                id: `serial:template`,
                type: 'serial',
                name: this.translate.instant('Serial connection'),
                icon: 'fas fa-microchip',
                isBuiltin: true,
                isTemplate: true,
            } as SerialProfile,
            ...(await this.serial.listPorts()).map(p => SerialProfilesService.isFTDI(p) ? {
                // FTDI boards get their own group, named after the chip's serial number
                id: `serial:port-${slugify(p.name).replace('.', '-')}`,
                type: 'serial',
                name: `FTDI ${p.serialNumber ?? p.name.replace(/^.*\//, '')}`,
                group: FTDI_GROUP_NAME,
                icon: 'fas fa-microchip',
                isBuiltin: true,
                options: {
                    port: p.name,
                    ...this.config.store.serial?.tmuxCommand ? { tmuxSession: SerialProfilesService.tmuxSessionFor(p) } : {},
                },
            } as SerialProfile : {
                id: `serial:port-${slugify(p.name).replace('.', '-')}`,
                type: 'serial',
                name: p.description ?
                    this.translate.instant('Serial: {description}', p) :
                    this.translate.instant('Serial'),
                icon: 'fas fa-microchip',
                isBuiltin: true,
                options: {
                    port: p.name,
                },
            } as SerialProfile),
        ]
    }

    async getNewTabParameters (profile: SerialProfile): Promise<NewTabParameters<SerialTabComponent>> {
        console.info('[serial] new tab for', profile.id, 'tmuxSession =', profile.options.tmuxSession ?? '(none)')
        if (profile.options.tmuxSession && this.config.store.serial?.tmuxCommand) {
            return this.getTmuxTabParameters(profile) as any
        }
        // No device set: ask. The web build picks its own port when the session starts.
        const askForPort = !profile.options.port && this.hostApp.platform !== Platform.Web
        if (askForPort || !profile.options.baudrate) {
            profile = deepClone({ ...profile })
        }

        if (askForPort) {
            const ports = await this.serial.listPorts()
            if (!ports.length) {
                this.notifications.error(this.translate.instant('No serial ports found'))
                throw new Error('No serial ports found')
            }
            profile.options.port = ports.length === 1 ? ports[0].name : await this.selector.show(
                this.translate.instant('Select a serial port'),
                ports.map(p => ({
                    name: p.name,
                    description: p.description,
                    result: p.name,
                })),
            )
        }

        if (!profile.options.baudrate) {
            profile.options.baudrate = await this.selector.show(
                this.translate.instant('Baud rate'),
                this.serial.getBaudRates().map(x => ({
                    name: x.toString(), result: x, weight: x,
                })),
            )
        }
        return {
            type: SerialTabComponent,
            inputs: { profile },
        }
    }

    /** Attaches to the port's tmux session, starting it (after asking for the baud rate) when it is not running */
    private async getTmuxTabParameters (profile: SerialProfile): Promise<NewTabParameters<BaseTabComponent>> {
        const running = (await this.getProfileStatus(profile))?.active ?? false
        let command: string|undefined = undefined
        if (!running) {
            const baud = profile.options.baudrate ?? await this.selector.show(
                this.translate.instant('Baud rate'),
                this.serial.getBaudRates().map(x => ({ name: x.toString(), result: x, weight: x })),
            )
            const cfg = this.config.store.serial
            const logFile = cfg.logToFile && cfg.logDirectory ? path.join(expandHome(cfg.logDirectory), serialLogFileName(profile.options.port)) : ''
            const fill: Record<string, string> = { port: profile.options.port, baud: baud.toString(), logFile }
            command = (cfg.tmuxCommand as string).replace(/\{(port|baud|logFile)\}/g, (_match, k: string) => SerialProfilesService.shellQuote(fill[k]))
        }
        const local = this.profiles.getConfigProxyForProfile(this.tmuxProfileFor(profile, command))
        const params = await this.localProvider()!.getNewTabParameters(local as any)
        return params
    }

    getSuggestedName (profile: SerialProfile): string {
        return this.getDescription(profile)
    }

    getDescription (profile: SerialProfile): string {
        return profile.options.port
    }

    quickConnect (query: string): PartialProfile<SerialProfile> {
        let port = query
        let baudrate = 115200
        if (query.includes('@')) {
            baudrate = parseInt(port.split('@')[1]) || baudrate
            port = port.split('@')[0]
        } else if (query.includes(':')) {
            baudrate = parseInt(port.split(':')[1]) || baudrate
            port = port.split(':')[0]
        }

        return {
            name: query,
            type: 'serial',
            options: {
                port,
                baudrate,
            },
        }
    }

    intoQuickConnectString (profile: SerialProfile): string|null {
        if (!profile.options.port) {
            return null
        }
        // baudrate defaults to null ("not chosen yet"), unlike ssh/telnet's real port
        // defaults - so null and 115200 both render bare, and both parse back to 115200
        const { port, baudrate } = profile.options
        return baudrate && baudrate !== 115200 ? `${port}@${baudrate}` : port
    }
}
