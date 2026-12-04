import { Injectable } from '@angular/core'
import { ConfigService } from './config.service'
import { LogService, Logger } from './log.service'
import { PlatformService } from '../api/platform'
import { HostAppService, Platform } from '../api/hostApp'

export type LatinInputMode = 'off'|'passwords'|'always'

/** Lines that end in a password-style prompt; the match is on the cursor line only */
const PASSWORD_PROMPT = /(?:password|passphrase|passcode|verification code|one-time code|otp|암호|비밀번호|인증 ?(?:번호|코드)|パスワード)[^:：]{0,40}[:：]\s*$/i

/**
 * Switches the keyboard to a Latin input source where Korean/Japanese/Chinese input would only
 * get in the way: password prompts, and terminals of profiles that asked for it (macOS only).
 */
@Injectable({ providedIn: 'root' })
export class InputSourceService {
    private logger: Logger
    private lastSwitch = 0
    private warned = false

    constructor (
        private config: ConfigService,
        private platform: PlatformService,
        private hostApp: HostAppService,
        log: LogService,
    ) {
        this.logger = log.create('input-source')
    }

    get mode (): LatinInputMode {
        if (this.hostApp.platform !== Platform.macOS) {
            return 'off'
        }
        return this.config.store.terminal?.switchToLatinInput ?? 'off'
    }

    get sourceID (): string {
        return this.config.store.terminal?.latinInputSource || 'com.apple.keylayout.ABC'
    }

    static isPasswordPrompt (line: string): boolean {
        return PASSWORD_PROMPT.test(line)
    }

    /** A password or passphrase is about to be typed (terminal prompt or Tabby's own dialog) */
    async onPasswordPrompt (): Promise<void> {
        if (this.mode !== 'off') {
            await this.switchToLatin()
        }
    }

    /** A terminal tab took focus; switches in "always" mode or when the profile asks for it */
    async onTerminalFocus (profile?: { latinInputOnFocus?: boolean }|null): Promise<void> {
        const mode = this.mode
        if (mode === 'always' || mode !== 'off' && profile?.latinInputOnFocus) {
            await this.switchToLatin()
        }
    }

    private async switchToLatin (): Promise<void> {
        const now = Date.now()
        if (now - this.lastSwitch < 300) {
            return
        }
        this.lastSwitch = now
        try {
            if (!await this.platform.selectInputSource(this.sourceID) && !this.warned) {
                this.warned = true
                this.logger.warn(`input source switching is not supported on this platform`)
            }
        } catch (err) {
            if (!this.warned) {
                this.warned = true
                this.logger.warn(`could not switch the input source to ${this.sourceID}: ${err instanceof Error ? err.message : String(err)}`)
            }
        }
    }
}
