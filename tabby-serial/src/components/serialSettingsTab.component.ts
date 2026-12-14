import { Component, HostBinding } from '@angular/core'
import { ConfigService, HostAppService, Platform, PlatformService } from 'tabby-core'

/** @hidden */
@Component({
    templateUrl: './serialSettingsTab.component.pug',
})
export class SerialSettingsTabComponent {
    Platform = Platform

    @HostBinding('class.content-box') true

    constructor (
        public config: ConfigService,
        public hostApp: HostAppService,
        private platform: PlatformService,
    ) { }

    async pickLogDirectory (): Promise<void> {
        const dir = await this.platform.pickDirectory()
        if (dir) {
            this.config.store.serial.logDirectory = dir
            await this.config.save()
        }
    }
}
