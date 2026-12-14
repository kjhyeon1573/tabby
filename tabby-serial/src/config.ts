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
        },
    }

    platformDefaults = { }
}
