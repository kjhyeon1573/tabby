import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import {
    encodeRequestIdentities, parseIdentitiesAnswer, fingerprintOf, sameFingerprint, listAgentIdentities,
} from '../src/session/agentIdentities.ts'

function u32 (n: number): number[] {
    return [n >>> 24 & 0xff, n >>> 16 & 0xff, n >>> 8 & 0xff, n & 0xff]
}

function sshString (bytes: Uint8Array|string): number[] {
    const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes
    return [...u32(data.length), ...data]
}

function identitiesAnswer (keys: { blob: Uint8Array, comment: string }[]): Uint8Array {
    const body = [12, ...u32(keys.length)]
    for (const key of keys) {
        body.push(...sshString(key.blob), ...sshString(key.comment))
    }
    return new Uint8Array([...u32(body.length), ...body])
}

const keyA = new Uint8Array([0, 0, 0, 11, ...new TextEncoder().encode('ssh-ed25519'), 0, 0, 0, 3, 1, 2, 3])
const keyB = new Uint8Array([0, 0, 0, 7, ...new TextEncoder().encode('ssh-rsa'), 0, 0, 0, 2, 9, 9])

test('request message is a single REQUEST_IDENTITIES byte', () => {
    assert.deepEqual([...encodeRequestIdentities()], [0, 0, 0, 1, 11])
})

test('fingerprint matches OpenSSH formatting', () => {
    const expected = 'SHA256:' + createHash('sha256').update(keyA).digest('base64').replace(/=+$/, '')
    assert.equal(fingerprintOf(keyA), expected)
    assert.ok(!fingerprintOf(keyA).endsWith('='))
    assert.ok(sameFingerprint(fingerprintOf(keyA), fingerprintOf(keyA) + '='))
    assert.ok(!sameFingerprint(fingerprintOf(keyA), fingerprintOf(keyB)))
})

test('parses an identities answer with several keys', () => {
    const answer = identitiesAnswer([{ blob: keyA, comment: 'laptop' }, { blob: keyB, comment: 'work' }])
    const identities = parseIdentitiesAnswer(answer)
    assert.ok(identities)
    assert.equal(identities.length, 2)
    assert.deepEqual([...identities[0].blob], [...keyA])
    assert.equal(identities[0].comment, 'laptop')
    assert.equal(identities[0].fingerprint, fingerprintOf(keyA))
    assert.equal(identities[1].comment, 'work')
})

test('returns null until the whole message has arrived', () => {
    const answer = identitiesAnswer([{ blob: keyA, comment: 'laptop' }])
    assert.equal(parseIdentitiesAnswer(answer.subarray(0, 2)), null)
    assert.equal(parseIdentitiesAnswer(answer.subarray(0, answer.length - 1)), null)
    assert.ok(parseIdentitiesAnswer(answer))
})

test('an agent failure reply means no identities', () => {
    assert.deepEqual(parseIdentitiesAnswer(new Uint8Array([0, 0, 0, 1, 5])), [])
})

test('rejects unexpected message types', () => {
    assert.throws(() => parseIdentitiesAnswer(new Uint8Array([0, 0, 0, 1, 6])), /unexpected agent message type 6/)
})

class FakeStream {
    written: Uint8Array[] = []
    closed = false
    private onData: ((data: Uint8Array) => void)|null = null
    private onComplete: (() => void)|null = null
    private reply: Uint8Array|null
    private chunkSize: number

    constructor (reply: Uint8Array|null, chunkSize = 1000) {
        this.reply = reply
        this.chunkSize = chunkSize
    }

    async write (data: Uint8Array): Promise<void> {
        this.written.push(data)
        if (!this.reply) {
            return
        }
        for (let i = 0; i < this.reply.length; i += this.chunkSize) {
            this.onData?.(this.reply.subarray(i, i + this.chunkSize))
        }
    }

    async close (): Promise<void> {
        this.closed = true
    }

    subscribe (onData: (data: Uint8Array) => void, _onError: (error: unknown) => void, onComplete: () => void): { unsubscribe (): void } {
        this.onData = onData
        this.onComplete = onComplete
        return { unsubscribe: () => { this.onData = null } }
    }

    complete (): void {
        this.onComplete?.()
    }
}

test('lists identities over a stream even when the reply is fragmented', async () => {
    const stream = new FakeStream(identitiesAnswer([{ blob: keyA, comment: 'a' }, { blob: keyB, comment: 'b' }]), 3)
    const identities = await listAgentIdentities(stream)
    assert.deepEqual(identities.map(x => x.comment), ['a', 'b'])
    assert.deepEqual([...stream.written[0]], [0, 0, 0, 1, 11])
    assert.ok(stream.closed)
})

test('rejects when the agent closes without answering or stays silent', async () => {
    const silent = new FakeStream(null)
    const pending = listAgentIdentities(silent, 20)
    silent.complete()
    await assert.rejects(pending, /closed the connection/)

    const mute = new FakeStream(null)
    await assert.rejects(listAgentIdentities(mute, 20), /did not answer/)
    assert.ok(mute.closed)
})
