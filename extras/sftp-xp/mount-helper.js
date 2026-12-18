// rclone 마운트 하나를 맡아서 돌보는 도우미. 플러그인(mount.js)이 node 로 실행한다.
// 표준 입력이 닫히면(해제를 눌렀거나 Tabby가 꺼짐) 업로드를 마친 뒤 rclone을 끝낸다.
// 표준 출력: 한 줄에 JSON 하나 ({type: ready | error | waiting | exit})
const { spawn, spawnSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const net = require('net')
const path = require('path')
const win = process.platform === 'win32'

const { rclone, args, mountPath, remote, host, sshPort } = JSON.parse(process.argv[2])
const realPath = path.join(fs.realpathSync(path.dirname(mountPath)), path.basename(mountPath))
const user = 'sftpxp', pass = crypto.randomBytes(24).toString('hex')
const send = message => { try { process.stdout.write(JSON.stringify(message) + '\n') } catch {} }
process.stdout.on('error', () => {})   // Tabby가 먼저 꺼지면 받을 곳이 없다
const sleep = ms => new Promise(r => setTimeout(r, ms))

let port = 0, ready = false, stopping = false, lost = false, unsent = 0, lastError = ''
const env = { ...process.env, RCLONE_RC_USER: user, RCLONE_RC_PASS: pass }
const child = spawn(rclone, [...args, '--rc', '--rc-addr', '127.0.0.1:0', '--log-level', 'NOTICE'], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })

let buffer = ''
child.stderr.on('data', data => {
    buffer += data
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop()
    for (const line of lines) {
        port ||= +(/Serving remote control on http:\/\/127\.0\.0\.1:(\d+)/.exec(line)?.[1] ?? 0)
        if (/ERROR|CRITICAL|Fatal|Failed/i.test(line)) {
            lastError = line.replace(/^\S+ \S+\s+/, '')
        }
    }
})
child.on('error', e => { cleanup(); send({ type: 'error', message: e.code === 'ENOENT' ? 'rclone을 찾을 수 없습니다' : e.message }); process.exit(1) })
child.on('exit', () => {
    cleanup()
    const lostMessage = '서버가 응답하지 않아 해제했습니다' + (unsent ? ` (못 올린 파일 ${unsent}개는 같은 폴더를 쓰기 가능으로 다시 마운트하면 올라갑니다)` : '')
    send(ready ? { type: 'exit', expected: stopping && !lost, message: lost ? lostMessage : lastError } : { type: 'error', message: lastError || 'rclone이 바로 종료됐습니다' })
    setTimeout(() => process.exit(0), 50)
})

// 마운트됐는가. macOS·Linux는 마운트 목록으로 본다: 죽은 마운트는 폴더를 직접 조회하면 멈추거나 오류가 난다
function mounted () {
    if (win) {
        return fs.existsSync(mountPath)
    }
    if (process.platform === 'darwin') {
        return (spawnSync('/sbin/mount', { encoding: 'utf8', timeout: 5000 }).stdout ?? '').normalize().includes(` on ${realPath.normalize()} (`)
    }
    const unescape = s => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
    return fs.readFileSync('/proc/self/mounts', 'utf8').split('\n').some(l => unescape(l.split(' ')[1] ?? '') === realPath)
}

// macOS·Linux: rclone이 마운트를 못 풀고 끝났으면 직접 풀고, 비어 있는 마운트 폴더를 지운다
function cleanup () {
    if (win) {
        return
    }
    const tries = process.platform === 'darwin' ? [['/sbin/umount', ['-f', realPath]], ['/usr/sbin/diskutil', ['unmount', 'force', realPath]]]
        : [['fusermount3', ['-uz', realPath]], ['fusermount', ['-uz', realPath]]]
    for (const [cmd, a] of tries) {
        if (!mounted()) {
            break
        }
        spawnSync(cmd, a, { stdio: 'ignore', timeout: 10000 })
    }
    if (!mounted()) {
        try { fs.rmdirSync(realPath) } catch {}   // 비어 있지 않으면 지우지 않는다
    }
}

function rc (command, params = {}) {
    return new Promise((resolve, reject) => {
        const request = http.request({ host: '127.0.0.1', port, path: '/' + command, method: 'POST', auth: `${user}:${pass}`, headers: { 'Content-Type': 'application/json' } }, response => {
            let body = ''
            response.on('data', d => { body += d })
            response.on('end', () => {
                clearTimeout(timer)
                try { response.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error(body)) } catch (e) { reject(e) }
            })
        })
        const timer = setTimeout(() => request.destroy(new Error('timeout')), 5000)
        request.on('error', e => { clearTimeout(timer); reject(e) })
        request.end(JSON.stringify(params))
    })
}

// 서버가 살아 있는가: rclone의 SFTP 연결로 물어보고, 답이 없으면 SSH 포트에 접속되는지 본다
async function alive () {
    try {
        await rc('operations/stat', { fs: remote, remote: '' })
        return true
    } catch {}
    return new Promise(resolve => {
        const socket = net.connect({ host, port: sshPort })
        const done = ok => { clearTimeout(timer); socket.destroy(); resolve(ok) }
        const timer = setTimeout(() => done(false), 4000)
        // 접속만 되고 SSH 인사말이 없으면 응답하지 않는 것으로 본다
        socket.once('data', () => done(true)).once('error', () => done(false)).once('close', () => done(false))
    })
}

// 10초마다 확인해서 세 번 연속(약 30초) 응답이 없으면 해제한다. 그대로 두면 탐색기까지 멈춘다
async function watch () {
    for (let failures = 0; child.exitCode === null;) {
        const next = sleep(10000)
        failures = await alive() ? 0 : failures + 1
        if (failures >= 3) {
            lost = true
            await pendingUploads().then(n => { unsent = n }, () => {})
            return quit()
        }
        await next
    }
}

async function pendingUploads () {
    const cache = (await rc('vfs/stats')).diskCache
    return (cache?.uploadsInProgress ?? 0) + (cache?.uploadsQueued ?? 0)
}

async function quit () {
    if (port) {
        await rc('core/quit').catch(() => {})
        await sleep(3000)
    }
    child.kill()
    await sleep(5000)
    child.kill('SIGKILL')
}

async function stop () {
    if (stopping) {
        return
    }
    stopping = true
    // 올리는 중이거나 대기 중인 파일이 두 번 연속 없을 때까지 기다린다 (최대 10분).
    // 그래도 남은 파일은 rclone 캐시에 있고, 같은 폴더를 다시 마운트하면 이어서 올라간다
    for (let idle = 0, i = 0; ready && port && !lost && idle < 2 && i < 1200; i++) {
        try {
            const pending = await pendingUploads()
            if (pending && i % 10 === 0) {
                send({ type: 'waiting', pending })
            }
            idle = pending ? 0 : idle + 1
        } catch {
            break
        }
        await sleep(500)
    }
    await quit()
}

process.stdin.on('end', stop).on('close', stop).on('error', stop).resume()

;(async () => {
    for (let i = 0; i < 150 && !stopping; i++) {
        if (mounted()) {
            ready = true
            send({ type: 'ready' })
            return host && watch()
        }
        await sleep(200)
    }
    if (!stopping) {
        lastError ||= '30초 안에 연결되지 않았습니다'
        child.kill()
    }
})()
