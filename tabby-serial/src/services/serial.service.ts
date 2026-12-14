import { Injectable } from '@angular/core'
import WSABinding from 'serialport-binding-webserialapi'
import AbstractBinding from '@serialport/binding-abstract'
import { autoDetect } from '@serialport/bindings-cpp'
import { ConfigService, HostAppService, Platform } from 'tabby-core'
import { SerialPortInfo, BAUD_RATES } from '../api'

@Injectable({ providedIn: 'root' })
export class SerialService {
    private constructor (
        private hostApp: HostAppService,
        private config: ConfigService,
    ) { }

    /** Preset baud rates plus the ones the user added (config `serial.customBaudRates`), ascending */
    getBaudRates (): number[] {
        const custom: number[] = this.config.store.serial?.customBaudRates ?? []
        return [...new Set([...BAUD_RATES, ...custom])].filter(x => x > 0).sort((a, b) => a - b)
    }

    /** Remembers a rate so every baud rate picker offers it */
    async addBaudRate (rate: number): Promise<void> {
        if (!rate || this.getBaudRates().includes(rate)) {
            return
        }
        const custom: number[] = this.config.store.serial.customBaudRates ?? []
        this.config.store.serial.customBaudRates = [...custom, rate].sort((a, b) => a - b)
        await this.config.save()
    }

    detectBinding (): typeof AbstractBinding {
        return this.hostApp.platform === Platform.Web ? WSABinding : autoDetect()
    }

    async listPorts (): Promise<SerialPortInfo[]> {
        try {
            const ports: SerialPortInfo[] = (await this.detectBinding().list()).map(x => ({
                name: x.path,
                description: `${x.manufacturer ?? ''} ${x.serialNumber ?? ''}`.trim() || undefined,
                manufacturer: x.manufacturer,
                serialNumber: x.serialNumber,
                vendorId: x.vendorId?.toLowerCase(),
                productId: x.productId?.toLowerCase(),
            }))
            return SerialService.dropDuplicateNodes(ports)
        } catch (err) {
            console.error('Failed to list serial ports', err)
            return []
        }
    }

    /**
     * On macOS a USB serial chip can show up twice when both its vendor driver and Apple's driver
     * attach (FTDI: /dev/tty.usbserial-<serial> and /dev/tty.usbserial-<n>). Of ports that share a
     * vendor, product and serial number, keep the one named after the serial number.
     */
    static dropDuplicateNodes (ports: SerialPortInfo[]): SerialPortInfo[] {
        const key = (p: SerialPortInfo) => p.vendorId && p.serialNumber ? `${p.vendorId}:${p.productId}:${p.serialNumber}` : null
        return ports.filter(p => {
            const k = key(p)
            if (!k) {
                return true
            }
            const twins = ports.filter(x => key(x) === k)
            if (twins.length < 2) {
                return true
            }
            const named = twins.find(x => x.name.includes(p.serialNumber!)) ?? twins[0]
            return named === p
        })
    }
}
