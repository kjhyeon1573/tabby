import { createHash } from 'node:crypto'

/*
 * Minimal client for the ssh-agent protocol's identity listing
 * (draft-miller-ssh-agent: SSH_AGENTC_REQUEST_IDENTITIES / SSH_AGENT_IDENTITIES_ANSWER).
 *
 * Asking the agent which keys it holds lets us skip agent-identity authentication for keys it
 * does not have: a signing request the agent refuses leaves the russh client in an inconsistent
 * protocol state, after which every remaining auth method fails too.
 */

const SSH_AGENT_FAILURE = 5
const SSH_AGENTC_REQUEST_IDENTITIES = 11
const SSH_AGENT_IDENTITIES_ANSWER = 12

export interface AgentIdentity {
    /** Public key blob as the agent sent it (SSH wire format) */
    blob: Uint8Array
    comment: string
    /** OpenSSH-style fingerprint, e.g. `SHA256:...` without base64 padding */
    fingerprint: string
}

/** The complete agent message asking for the identity list */
export function encodeRequestIdentities (): Uint8Array {
    return new Uint8Array([0, 0, 0, 1, SSH_AGENTC_REQUEST_IDENTITIES])
}

/** OpenSSH-style SHA256 fingerprint of a public key blob */
export function fingerprintOf (blob: Uint8Array): string {
    const digest = createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
    return `SHA256:${digest}`
}

/** True when two fingerprint strings name the same key, ignoring base64 padding differences */
export function sameFingerprint (a: string, b: string): boolean {
    return a.replace(/=+$/, '') === b.replace(/=+$/, '')
}

function readUint32 (data: Uint8Array, offset: number): number {
    if (offset + 4 > data.length) {
        throw new RangeError('truncated agent message')
    }
    return ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0
}

function readString (data: Uint8Array, offset: number): [Uint8Array, number] {
    const length = readUint32(data, offset)
    const start = offset + 4
    if (start + length > data.length) {
        throw new RangeError('truncated agent message')
    }
    return [data.subarray(start, start + length), start + length]
}

/**
 * Parses the agent's reply once it has fully arrived.
 *
 * Returns `null` while the message is still incomplete, the identities for an
 * SSH_AGENT_IDENTITIES_ANSWER, and an empty list for SSH_AGENT_FAILURE (an agent that cannot
 * list keys will not be able to sign with them either). Any other message type is an error.
 */
export function parseIdentitiesAnswer (data: Uint8Array): AgentIdentity[]|null {
    if (data.length < 4) {
        return null
    }
    const length = readUint32(data, 0)
    if (data.length < 4 + length) {
        return null
    }
    if (length < 1) {
        throw new Error('empty agent message')
    }
    const type = data[4]
    if (type === SSH_AGENT_FAILURE) {
        return []
    }
    if (type !== SSH_AGENT_IDENTITIES_ANSWER) {
        throw new Error(`unexpected agent message type ${type}`)
    }
    const message = data.subarray(0, 4 + length)
    const count = readUint32(message, 5)
    const identities: AgentIdentity[] = []
    let offset = 9
    for (let i = 0; i < count; i++) {
        const [blob, afterBlob] = readString(message, offset)
        const [comment, afterComment] = readString(message, afterBlob)
        identities.push({
            blob,
            comment: new TextDecoder().decode(comment),
            fingerprint: fingerprintOf(blob),
        })
        offset = afterComment
    }
    return identities
}

export interface AgentStreamLike {
    write: (data: Uint8Array) => Promise<void>
    close: () => Promise<void>
    subscribe: (onData: (data: Uint8Array) => void, onError: (error: unknown) => void, onComplete: () => void) => { unsubscribe: () => void }
}

/**
 * Lists the identities an agent holds over an already connected agent stream. The stream is
 * closed afterwards. Rejects on protocol errors, a closed stream, or after `timeoutMs`.
 */
export function listAgentIdentities (stream: AgentStreamLike, timeoutMs = 3000): Promise<AgentIdentity[]> {
    return new Promise<AgentIdentity[]>((resolve, reject) => {
        let buffer = new Uint8Array(0)
        let settled = false
        let timer: ReturnType<typeof setTimeout>|null = null
        let subscription: { unsubscribe: () => void }|null = null
        const finish = (error: unknown, identities?: AgentIdentity[]) => {
            if (settled) {
                return
            }
            settled = true
            if (timer) {
                clearTimeout(timer)
            }
            subscription?.unsubscribe()
            stream.close().catch(() => null)
            if (error) {
                reject(error instanceof Error ? error : new Error(String(error)))
            } else {
                resolve(identities ?? [])
            }
        }
        timer = setTimeout(() => finish(new Error(`agent did not answer within ${timeoutMs} ms`)), timeoutMs)
        subscription = stream.subscribe(chunk => {
            const next = new Uint8Array(buffer.length + chunk.length)
            next.set(buffer)
            next.set(chunk, buffer.length)
            buffer = next
            try {
                const identities = parseIdentitiesAnswer(buffer)
                if (identities) {
                    finish(null, identities)
                }
            } catch (error) {
                finish(error)
            }
        }, error => finish(error), () => finish(new Error('agent closed the connection')))
        stream.write(encodeRequestIdentities()).catch(error => finish(error))
    })
}
