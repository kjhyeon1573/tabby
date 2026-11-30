import { Injectable, Injector } from '@angular/core'
import { TabRecoveryProvider, NewTabParameters, RecoveryToken, ProfilesService } from 'tabby-core'

import { TerminalTabComponent } from './components/terminalTab.component'
import { LocalProfilesService } from './profiles'

/** @hidden */
@Injectable()
export class RecoveryProvider extends TabRecoveryProvider<TerminalTabComponent> {
    constructor (private injector: Injector) { super() }

    async applicableTo (recoveryToken: RecoveryToken): Promise<boolean> {
        return recoveryToken.type === 'app:local-tab'
    }

    async recover (recoveryToken: RecoveryToken): Promise<NewTabParameters<TerminalTabComponent>> {
        return {
            type: TerminalTabComponent,
            inputs: {
                profile: this.injector.get(ProfilesService).getConfigProxyForProfile(await this.getProfileToRecover(recoveryToken.profile)),
                savedState: recoveryToken.savedState,
            },
        }
    }

    /**
     * The token carries a snapshot of the profile from when the tab was open. A tmux / psmux
     * session tab only reattaches to its session, so it follows the profile as it is configured
     * now: a command or argument fixed in the settings must not keep failing in a restored tab.
     */
    private async getProfileToRecover (saved: any): Promise<any> {
        if (!saved?.id || this.injector.get(LocalProfilesService).getTmuxSessionName(saved) === null) {
            return saved
        }
        const profiles = await this.injector.get(ProfilesService).getProfiles({ includeBuiltin: false, clone: true }).catch(() => [])
        const current = profiles.find(x => x.id === saved.id && x.type === saved.type)
        return current ?? saved
    }
}
