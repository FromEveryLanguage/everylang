// Creates a temporary aggregate device wrapping one existing device, holds it, then destroys it:
// an "unplug" with no hardware. usage: fake-unplug WRAPPED_UID HOLD_S GONE_S HOLD_S
import CoreAudio
import Foundation
let a = CommandLine.arguments
func hold(_ s: Double) {
    let d: [String: Any] = [kAudioAggregateDeviceNameKey: "Feeder Spike Board", kAudioAggregateDeviceUIDKey: "feeder-spike-board",
        kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: a[1]]]]
    var id = AudioObjectID(0)
    print("create", AudioHardwareCreateAggregateDevice(d as CFDictionary, &id)); fflush(stdout)
    Thread.sleep(forTimeInterval: s)
    print("destroy", AudioHardwareDestroyAggregateDevice(id)); fflush(stdout)
}
hold(Double(a[2])!); Thread.sleep(forTimeInterval: Double(a[3])!); hold(Double(a[4])!)
