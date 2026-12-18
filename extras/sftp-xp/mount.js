// patch.js 가 플러그인 index.js 맨 앞에 넣는 코드: 원격 폴더를 로컬 경로에 마운트
var sftpXpMount = (() => {
    const { spawn } = require('child_process')
    const fs = require('fs'), os = require('os'), path = require('path')
    const helper = path.join(__dirname, 'sftp-xp-mount-helper.js')
    const mounts = new Map()
    const win = process.platform === 'win32', mac = process.platform === 'darwin'
    // Dock 등에서 켠 앱은 셸의 PATH를 모르므로 흔한 설치 위치를 덧붙인다
    const env = win ? process.env : { ...process.env, PATH: [process.env.PATH,
        '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), 'bin')].filter(Boolean).join(':') }
    const fileManager = win ? '탐색기' : mac ? 'Finder' : '파일 관리자'
    const clean = name => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim()
    const keyOf = (info, remotePath) => `${info.user}@${info.host}:${info.port}:${remotePath}`
    const inside = (parent, child) => {
        const r = path.relative(parent, child)
        return r === '' || !r.startsWith('..') && !path.isAbsolute(r)
    }

    // SSH 탭에서 접속 정보를 뽑는다
    function describe (terminal) {
        const o = terminal.profile?.options ?? {}
        const info = {
            host: o.host, port: o.port || 22, user: terminal.sshSession?.authUsername || o.user,
            keys: (o.privateKeys ?? []).map(k => k.replace(/^file:\/\//, '')),
            indirect: !!(o.jumpHost || o.proxyCommand || o.socksProxyHost || o.httpProxyHost),
            label: clean((terminal.profile?.name ?? '').replace(/-tmux:.*$/, '')) || clean(o.host ?? '') || 'remote',
        }
        Object.defineProperty(info, 'terminal', { value: terminal })   // 탭이 닫히면 마운트를 푸는 데 쓴다
        return info
    }

    // SSH 탭이 닫히면 그 탭에서 만든 마운트를 모두 해제한다 (연결만 끊긴 경우는 그대로 둔다)
    const watched = new WeakSet()
    function releaseWithTab (terminal, notifications) {
        if (!terminal?.destroyed$ || watched.has(terminal)) {
            return
        }
        watched.add(terminal)
        terminal.destroyed$.subscribe(() => {
            for (const entry of [...mounts.values()].filter(m => m.terminal === terminal)) {
                unmount(entry, n => notifications.notice(`SSH 탭이 닫혀 업로드 중인 파일 ${n}개를 마친 뒤 해제합니다`))
                    .then(() => notifications.notice(`SSH 탭이 닫혀 마운트를 해제했습니다: ${entry.path}`))
            }
        })
    }

    // 비어 있는 새 경로. Windows(WinFsp)는 없는 경로에, macOS·Linux는 미리 만든 빈 폴더에 마운트한다
    function freePath (info, remotePath) {
        const base = path.join(os.homedir(), 'mnt', info.label, clean(path.posix.basename(remotePath)) || 'root')
        fs.mkdirSync(path.dirname(base), { recursive: true })
        for (let i = 1; ; i++) {
            const candidate = i === 1 ? base : `${base}-${i}`
            try { fs.lstatSync(candidate) } catch {
                if (!win) { fs.mkdirSync(candidate) }
                return candidate
            }
        }
    }

    function mount (info, remotePath, writable, onLost) {
        if (info.indirect) {
            throw new Error('점프 호스트나 프록시를 거치는 접속은 마운트할 수 없습니다')
        }
        const ssh = path.join(os.homedir(), '.ssh')
        const key = [...info.keys, path.join(ssh, 'id_ed25519'), path.join(ssh, 'id_rsa')].find(k => fs.existsSync(k))
        if (!key) {
            throw new Error('SSH 키 파일이 없어 마운트할 수 없습니다')
        }
        const mountPath = freePath(info, remotePath)
        const args = [
            mac ? 'nfsmount' : 'mount', `:sftp:${remotePath}`, mountPath,
            '--sftp-host', info.host, '--sftp-port', String(info.port), '--sftp-user', info.user,
            '--sftp-key-file', key, '--sftp-known-hosts-file', path.join(ssh, 'known_hosts'),
            '--dir-cache-time', '10s', '--vfs-cache-mode', writable ? 'writes' : 'minimal', '--vfs-write-back', '2s',
            ...writable ? [] : ['--read-only'],
        ]
        const child = spawn('node', [helper, JSON.stringify({ rclone: 'rclone', args, mountPath, remote: `:sftp:${remotePath}`, host: info.host, sshPort: info.port })], {
            env, windowsHide: true, detached: true, cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'],
        })
        child.stdin.on('error', () => {})
        const entry = { key: keyOf(info, remotePath), remotePath, path: mountPath, writable, child, onWaiting: null, terminal: info.terminal }
        entry.closed = new Promise(resolve => child.on('close', resolve))
        mounts.set(entry.key, entry)
        return new Promise((resolve, reject) => {
            let buffer = '', error = '도우미가 종료됐습니다', ready = false
            child.on('error', e => { mounts.delete(entry.key); win || fs.rmdir(mountPath, () => {}); reject(e.code === 'ENOENT' ? new Error('Node.js(node)를 찾을 수 없습니다') : e) })
            child.stdout.on('data', data => {
                buffer += data
                const lines = buffer.split('\n')
                buffer = lines.pop()
                for (const line of lines.filter(l => l.startsWith('{'))) {
                    const message = JSON.parse(line)
                    if (message.type === 'ready') { ready = true; resolve(entry) }
                    if (message.type === 'error') { error = message.message }
                    if (message.type === 'waiting') { entry.onWaiting?.(message.pending) }
                    if (message.type === 'exit' && !message.expected) { onLost(message.message) }
                }
            })
            child.on('close', () => {
                mounts.delete(entry.key)
                if (!ready) { reject(new Error(error)) }
            })
        })
    }

    async function unmount (entry, onWaiting) {
        entry.onWaiting = onWaiting
        entry.child.stdin.end()
        await entry.closed
    }

    // 창이 닫히거나 새로 고쳐지면 모두 해제한다 (마무리는 도우미가 한다)
    window.addEventListener('beforeunload', () => mounts.forEach(m => m.child.stdin.end()))

    // 파일 패널의 우클릭 메뉴에 넣을 항목. target 은 우클릭한 폴더 (빈 곳이면 현재 폴더)
    function menu (panel, target) {
        const local = panel.localPanel ?? panel
        const run = fn => async () => {
            try { await fn() } catch (e) { panel.notifications.error(`마운트: ${e.message ?? e}`) }
        }
        const release = entry => ({
            label: '마운트 해제', click: run(async () => {
                if (local.fs.kind === 'local' && inside(entry.path, local.path)) {
                    await local.goTo(path.dirname(entry.path))
                }
                await unmount(entry, n => panel.notifications.notice(`업로드 중인 파일 ${n}개를 마친 뒤 해제합니다`))
                panel.notifications.notice(`마운트를 해제했습니다: ${entry.path}`)
                await local.refresh()
            }),
        })
        if (panel.fs.kind === 'local') {
            return [...mounts.values()].filter(m => inside(m.path, target)).map(release)
        }
        const info = panel.fs.__sftpXpInfo
        if (!info?.host) {
            return []
        }
        const existing = mounts.get(keyOf(info, target))
        if (existing) {
            return [{ label: '마운트한 폴더로 이동', click: run(() => local.goTo(existing.path)) }, ...reveal(local, existing.path), release(existing)]
        }
        const start = writable => run(async () => {
            const entry = await mount(info, target, writable, reason => {
                panel.notifications.error(`마운트가 끊겼습니다: ${target} ${reason}`)
                if (local.fs.kind === 'local' && inside(entry.path, local.path)) {
                    local.goTo(path.dirname(entry.path)).catch(() => {})
                }
            })
            releaseWithTab(info.terminal, panel.notifications)
            panel.notifications.notice(`마운트했습니다${writable ? ' (쓰기 가능)' : ' (읽기 전용)'}: ${entry.path}`)
            await local.goTo(entry.path)
        })
        return [
            { label: '로컬에 마운트 (읽기 전용)', click: start(false) },
            { label: '로컬에 마운트 (쓰기 가능)', click: start(true) },
        ]
    }

    // 로컬 목록의 우클릭 메뉴: 폴더는 탐색기(Finder, 파일 관리자)로 열고, 파일은 들어 있는 폴더에서 선택해 보여준다
    function reveal (panel, target, isFile) {
        return panel.fs.kind === 'local' ? [{ label: `${fileManager}에서 열기`, click: () => showInExplorer(panel, target, isFile) }] : []
    }

    async function showInExplorer (panel, target, isFile) {
        const { shell } = require('electron')
        const file = path.normalize(target)
        const error = isFile ? shell.showItemInFolder(file) : await shell.openPath(file)
        if (error) {
            panel.notifications.error(`${fileManager}에서 열 수 없습니다: ${error}`)
        }
    }

    // 탐색기, Finder 등 바깥에서 끌어온 파일인가 (패널끼리의 드래그는 텍스트만 담는다)
    const hasFiles = event => !!event.dataTransfer?.types.includes('Files')

    // 바깥에서 끌어다 놓은 파일과 폴더를 dest 로 보낸다. 같은 이름이 있으면 플러그인이 번호를 붙인다
    async function dropFiles (panel, event, dest) {
        const { webUtils } = require('electron')
        const files = [...event.dataTransfer.files].map(f => webUtils.getPathForFile(f)).filter(Boolean)
        if (!files.length) {
            return
        }
        const local = panel.localPanel?.fs ?? panel.fs
        const verb = panel.fs.kind === 'remote' ? '업로드' : '복사'
        const name = files.length === 1 ? path.basename(files[0]) : `${files.length}개 항목`
        panel.notifications.notice(`${verb} 중: ${name}`)
        try {
            for (const file of files) {
                if (panel.fs.kind === 'local' && inside(file, dest)) {
                    throw new Error('폴더를 자기 자신 안에 넣을 수 없습니다')
                }
                await panel.transfer.copy(local, file, panel.fs, dest)
            }
            panel.notifications.notice(`${verb} 완료: ${name}`)
        } catch (e) {
            panel.notifications.error(`${verb} 실패: ${e.message ?? e}`)
        }
        await panel.refresh()
    }

    // 쓰기 가능한 마운트에 걸친 삭제면 확인 창에 덧붙일 경고
    function deleteWarning (panel, entries) {
        const hit = panel.fs.kind === 'local' && [...mounts.values()].some(m => m.writable &&
            entries.some(e => inside(m.path, e.path) || inside(e.path, m.path)))
        return hit ? '\n\n마운트된 폴더입니다. 서버의 원본이 삭제되며 되돌릴 수 없습니다.' : ''
    }

    return { describe, menu, reveal, hasFiles, dropFiles, deleteWarning }
})()
