// Writes the icon macOS shows for an installed app as a 1024x1024 PNG with alpha, in the light appearance
// (chrome-icons.mjs). The Liquid Glass look is drawn by the system, so this is the only way to get it as a still
// with a transparent background: ictool always puts the icon on its rounded background (glass.swift).
//   app-icon <app> <out.png>
import AppKit

let args = CommandLine.arguments
guard args.count == 3 else {
  FileHandle.standardError.write("usage: app-icon <app> <out.png>\n".data(using: .utf8)!)
  exit(2)
}
let size = 1024
let icon = NSWorkspace.shared.icon(forFile: args[1])
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
                           samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                           bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
NSAppearance(named: .aqua)!.performAsCurrentDrawingAppearance {
  icon.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
}
NSGraphicsContext.restoreGraphicsState()
try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: args[2]))
