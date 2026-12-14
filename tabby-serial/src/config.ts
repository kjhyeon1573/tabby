import { ConfigProvider } from 'tabby-core'

/** @hidden */
export class SerialConfigProvider extends ConfigProvider {
    defaults = {
        hotkeys: {
            serial: [
                'Alt-K',
            ],
            'restart-serial-session': [],
        },
        serial: {
            /** Show the send line / line ending / baud rate bar under serial terminals */
            inputBar: true,
            /** Baud rates added by the user on top of the presets */
            customBaudRates: [],
            /** Write what each serial session receives to <logDirectory>/<yyyymmdd>-<hhmmss>-<port>.log */
            logToFile: true,
            /** Where serial session logs go; a leading ~ is the home directory */
            logDirectory: '~/Workspace/Serial/Log',
            /**
             * When set, connected FTDI ports run inside a tmux session (ftdi-<serial number>) with
             * this shell command instead of Tabby's own serial terminal; {port}, {baud} and {logFile}
             * are filled in (shell-quoted, {logFile} empty while logging is off). The command should
             * exit when the port goes away, which ends the session.
             */
            tmuxCommand: '',
            /**
             * Newline handling for what serial ports send, used when the profile does not set its own
             * "Output newlines". 'implicit_cr' starts a new line on a bare LF, which boards that print
             * plain \n need; CR-only redraws (progress lines) are left alone.
             */
            outputNewlines: 'implicit_cr',
        },
    }

    platformDefaults = { }
}
