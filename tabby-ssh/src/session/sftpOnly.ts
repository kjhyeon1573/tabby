/* eslint-disable @typescript-eslint/no-empty-function */
import { Injector } from '@angular/core'
import { LogService } from 'tabby-core'
import { BaseSession } from 'tabby-terminal'
import { SSHSession } from './ssh'
import { SSHProfile } from '../api'

/**
 * Stands in for the shell of an SSH profile in SFTP-only mode, for servers that allow SFTP but
 * refuse a shell (e.g. NAS accounts). It opens no channel and only keeps the SSH connection
 * referenced, so the tab stays connected and the SFTP panel (and SFTP plugins) can use it.
 */
export class SSHSFTPOnlySession extends BaseSession {
    private ssh: SSHSession|null

    constructor (
        injector: Injector,
        ssh: SSHSession,
        profile: SSHProfile,
    ) {
        super(injector.get(LogService).create(`ssh-sftp-${profile.options.host}-${profile.options.port}`))
        this.ssh = ssh
    }

    async start (): Promise<void> {
        if (!this.ssh) {
            throw new Error('SSH session not set')
        }
        this.ssh.ref()
        this.ssh.willDestroy$.subscribe(() => {
            this.destroy()
        })
        this.open = true
    }

    resize (_columns: number, _rows: number): void { }

    /** There is no shell to type into */
    write (_data: Buffer): void { }

    kill (_signal?: string): void { }

    async destroy (): Promise<void> {
        this.ssh?.unref()
        this.ssh = null
        await super.destroy()
    }

    async getChildProcesses (): Promise<any[]> {
        return []
    }

    async gracefullyKillProcess (): Promise<void> { }

    supportsWorkingDirectory (): boolean {
        return false
    }

    async getWorkingDirectory (): Promise<string|null> {
        return null
    }
}
