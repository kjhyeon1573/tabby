import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/** Expands a leading ~ to the home directory */
export function expandHome (p: string): string {
    return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p
}

/** `<yyyymmdd>-<hhmmss>-<port>.log`, the port reduced to its last path segment */
export function serialLogFileName (port: string, at: Date = new Date()): string {
    const two = (n: number) => n.toString().padStart(2, '0')
    const date = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}`
    const time = `${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`
    const name = (port.split(/[\\/]/).pop() ?? port).replace(/[^A-Za-z0-9._-]+/g, '_') || 'serial'
    return `${date}-${time}-${name}.log`
}

/** Appends everything a serial session receives, byte for byte, to one file per session */
export class SerialSessionLog {
    private stream: fs.WriteStream|null = null

    private constructor (public readonly filePath: string) { }

    static async open (directory: string, port: string): Promise<SerialSessionLog> {
        const dir = expandHome(directory)
        await fs.promises.mkdir(dir, { recursive: true })
        const log = new SerialSessionLog(path.join(dir, serialLogFileName(port)))
        log.stream = fs.createWriteStream(log.filePath, { flags: 'a' })
        await new Promise<void>((resolve, reject) => {
            log.stream!.once('open', () => resolve())
            log.stream!.once('error', reject)
        })
        return log
    }

    write (data: Buffer): void {
        this.stream?.write(data)
    }

    close (): void {
        this.stream?.end()
        this.stream = null
    }
}
