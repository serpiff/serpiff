// Writes one frame of a GIF as a PNG: gif-frame <gif> <frame number, from 0> <output png>
// ImageIO hands back each frame already composed over the earlier ones (not just the changed rectangle),
// so the PNG is what the GIF shows at that frame. Used by orca-media.mjs.
import Foundation
import ImageIO
import UniformTypeIdentifiers

let a = CommandLine.arguments
guard a.count == 4, let index = Int(a[2]) else {
  FileHandle.standardError.write("usage: gif-frame <gif> <frame number> <output png>\n".data(using: .utf8)!)
  exit(2)
}
guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: a[1]) as CFURL, nil) else {
  FileHandle.standardError.write("cannot read \(a[1])\n".data(using: .utf8)!)
  exit(1)
}
let n = CGImageSourceGetCount(src)
guard index >= 0, index < n, let img = CGImageSourceCreateImageAtIndex(src, index, nil) else {
  FileHandle.standardError.write("frame \(index) is not in \(a[1]) (\(n) frames)\n".data(using: .utf8)!)
  exit(1)
}
guard let dst = CGImageDestinationCreateWithURL(URL(fileURLWithPath: a[3]) as CFURL, UTType.png.identifier as CFString, 1, nil) else { exit(1) }
CGImageDestinationAddImage(dst, img, nil)
if !CGImageDestinationFinalize(dst) { exit(1) }
