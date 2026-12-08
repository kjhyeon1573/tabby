import { Component, Input, ViewChild, ElementRef } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { ProfileHostInfo } from '../api/profileProvider'

export interface CloneGroupModalResult {
    groupName: string
    hostInfo: ProfileHostInfo
    /** Leading part of every source name that gets replaced */
    namePrefix: string
    newNamePrefix: string
    /** Icon class / color for every copy; empty keeps each source profile's own */
    icon: string
    color: string
}

/** Longest leading string shared by all names (e.g. "laptop tmux: " for "laptop tmux: main", "laptop tmux: 0") */
export function commonNamePrefix (names: string[]): string {
    if (!names.length) {
        return ''
    }
    let prefix = names[0]
    for (const name of names.slice(1)) {
        while (prefix && !name.startsWith(prefix)) {
            prefix = prefix.slice(0, -1)
        }
    }
    return prefix
}

/** Asks where a copied group of profiles should connect to and what to call it */
@Component({
    templateUrl: './cloneGroupModal.component.pug',
})
export class CloneGroupModalComponent {
    @Input() sourceGroupName = ''
    @Input() sourceNames: string[] = []
    @Input() groupName = ''
    @Input() host = ''
    @Input() port: number|null = null
    @Input() user = ''
    @Input() privateKey = ''
    @Input() namePrefix = ''
    @Input() newNamePrefix = ''
    @Input() icon = ''
    @Input() color = ''
    @ViewChild('input') input: ElementRef

    constructor (
        private modalInstance: NgbActiveModal,
    ) { }

    ngOnInit (): void {
        setTimeout(() => {
            this.input.nativeElement.focus()
        })
    }

    get preview (): string[] {
        return this.sourceNames.slice(0, 3).map(n => this.nameFor(n))
    }

    nameFor (name: string): string {
        return this.namePrefix && name.startsWith(this.namePrefix) ? this.newNamePrefix + name.slice(this.namePrefix.length) : name
    }

    get valid (): boolean {
        return !!this.host.trim() && !!this.groupName.trim()
    }

    ok (): void {
        if (!this.valid) {
            return
        }
        const result: CloneGroupModalResult = {
            groupName: this.groupName.trim(),
            hostInfo: {
                host: this.host.trim(),
                port: this.port ? Number(this.port) : undefined,
                user: this.user.trim() || undefined,
                privateKeys: this.privateKey.trim() ? [this.privateKey.trim()] : undefined,
            },
            namePrefix: this.namePrefix,
            newNamePrefix: this.newNamePrefix,
            icon: this.icon.trim(),
            color: this.color.trim(),
        }
        this.modalInstance.close(result)
    }

    cancel (): void {
        this.modalInstance.close(null)
    }
}
