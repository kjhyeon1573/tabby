// Prints the current keyboard input source ID, or selects the one given as the argument.
// Built by scripts/build-macos.mjs into extras/macos/input-source; Tabby runs it to switch to a
// Latin layout at password prompts and in profiles that ask for it.
import Carbon
import Foundation

let args = CommandLine.arguments
if args.count < 2 {
    if let current = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
       let ptr = TISGetInputSourceProperty(current, kTISPropertyInputSourceID) {
        print(Unmanaged<CFString>.fromOpaque(ptr).takeUnretainedValue() as String)
    }
    exit(0)
}

let wanted = args[1]
let filter = [kTISPropertyInputSourceID as String: wanted] as CFDictionary
guard let list = TISCreateInputSourceList(filter, false)?.takeRetainedValue() as? [TISInputSource],
      let source = list.first else {
    FileHandle.standardError.write("input source not found or not enabled: \(wanted)\n".data(using: .utf8)!)
    exit(1)
}
let status = TISSelectInputSource(source)
if status != noErr {
    FileHandle.standardError.write("TISSelectInputSource failed: \(status)\n".data(using: .utf8)!)
    exit(2)
}
