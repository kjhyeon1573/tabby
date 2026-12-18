import test from 'node:test'
import assert from 'node:assert/strict'
import { parseTmuxSessionList, TMUX_LIST_SESSIONS_FORMAT } from '../src/api/tmuxStatus'

test('the list format carries the background flag between working and the activity time', () => {
    assert.match(TMUX_LIST_SESSIONS_FORMAT, /@tabby-working\}\t#\{@tabby-background\}\t#\{window_activity\}/)
})

test('parseTmuxSessionList reads the flags, the activity time and a cwd with tabs', () => {
    const sessions = parseTmuxSessionList([
        '2\t13018\tclaude\t\t\t1\t1797514378\t/home/u/a\tb',
        'main\t12\tzsh\t1\t0\t\t1797514000\t/home/u',
        'short\t1\tzsh\t\t\t1797514000',
    ].join('\n'))
    assert.deepEqual(sessions.get('2'), {
        name: '2', cwd: '/home/u/a\tb', currentCommand: 'claude', shellPID: 13018,
        attention: false, working: false, background: true, activityAt: 1797514378000,
    })
    const { attention, working, background } = sessions.get('main') ?? {}
    assert.deepEqual({ attention, working, background }, { attention: true, working: false, background: false })
    assert.equal(sessions.has('short'), false)
})
