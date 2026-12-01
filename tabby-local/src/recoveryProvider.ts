import { Injectable, Injector } from '@angular/core'
import { TabRecoveryProvider, NewTabParameters, RecoveryToken, ProfilesService, NotificationsService, TranslateService } from 'tabby-core'

import { TerminalTabComponent } from './components/terminalTab.component'
import { isTmuxProfile, ensureTmuxRestored } from './tmux'

/** @hidden */
@Injectable()
export class RecoveryProvider extends TabRecoveryProvider<TerminalTabComponent> {
    constructor (private injector: Injector) { super() }

    async applicableTo (recoveryToken: RecoveryToken): Promise<boolean> {
        return recoveryToken.type === 'app:local-tab'
    }

    async recover (recoveryToken: RecoveryToken): Promise<NewTabParameters<TerminalTabComponent>> {
        const profile = recoveryToken.profile
        if (isTmuxProfile(profile)) {
            // Recovered tmux tabs are the first tmux clients after a reboot: give continuum a chance
            // to restore the saved sessions before `new-session -A` would create empty ones.
            const notifications = this.injector.get(NotificationsService)
            const translate = this.injector.get(TranslateService)
            await ensureTmuxRestored(profile.options.command, text => notifications.info(translate.instant(text)))
        }
        return {
            type: TerminalTabComponent,
            inputs: {
                profile: this.injector.get(ProfilesService).getConfigProxyForProfile(profile),
                savedState: recoveryToken.savedState,
            },
        }
    }
}
