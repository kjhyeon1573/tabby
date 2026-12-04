import { Component, Input, ViewChild, ElementRef } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'

export interface TmuxProfilesModalResult {
    sessions: string[]
    namePattern: string
    groupName: string
    pinFirst: boolean
}

/**
 * Expands a session list such as "main, 0-10" into names: items are separated by commas or
 * whitespace, and "a-b" with two integers is the inclusive range between them.
 */
export function parseTmuxSessionList (text: string): string[] {
    const out: string[] = []
    for (const item of text.split(/[,\s]+/).map(x => x.trim()).filter(Boolean)) {
        const range = /^(\d+)-(\d+)$/.exec(item)
        if (range) {
            const [from, to] = [parseInt(range[1]), parseInt(range[2])]
            const step = from <= to ? 1 : -1
            for (let i = from; i !== to + step; i += step) {
                out.push(String(i))
            }
        } else {
            out.push(item)
        }
    }
    return [...new Set(out)]
}

/** Asks for the tmux sessions to make profiles for, one profile per session */
@Component({
    templateUrl: './tmuxProfilesModal.component.pug',
})
export class TmuxProfilesModalComponent {
    @Input() baseName = ''
    @Input() sessionList = 'main, 0-10'
    @Input() namePattern = '{session}'
    @Input() groupName = ''
    @Input() pinFirst = true
    @ViewChild('input') input: ElementRef

    constructor (
        private modalInstance: NgbActiveModal,
    ) { }

    ngOnInit (): void {
        setTimeout(() => {
            this.input.nativeElement.focus()
        })
    }

    get sessions (): string[] {
        return parseTmuxSessionList(this.sessionList)
    }

    get preview (): string[] {
        return this.sessions.slice(0, 3).map(s => this.nameFor(s))
    }

    nameFor (session: string): string {
        return this.namePattern.includes('{session}') ? this.namePattern.replace(/\{session\}/g, session) : `${this.namePattern} ${session}`
    }

    ok (): void {
        const sessions = this.sessions
        if (!sessions.length) {
            return
        }
        const result: TmuxProfilesModalResult = {
            sessions,
            namePattern: this.namePattern.includes('{session}') ? this.namePattern : `${this.namePattern} {session}`,
            groupName: this.groupName.trim(),
            pinFirst: this.pinFirst,
        }
        this.modalInstance.close(result)
    }

    cancel (): void {
        this.modalInstance.close(null)
    }
}
