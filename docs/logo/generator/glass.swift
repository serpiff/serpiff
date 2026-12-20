// Image steps for glass.mjs (see there). Writes 8-bit sRGB PNGs.
//   glass matte <on-black> <on-white> <empty-black> <empty-white> <out.png> [<x> <y> <w> <h>]
//     Recovers the artwork with its alpha from two ictool renders over a black and a white background
//     (ictool always draws the icon's background). A render is (1 - a) * base + F, and the base is taken
//     per pixel from the same icon rendered with empty layers, so the gradient and the rim of the
//     background cancel out. An alpha under 1.5/255 is noise and becomes 0. Optionally crops to the given
//     rectangle (pixels, top-left origin) and prints the largest alpha on the crop's border, so a crop that cuts
//     the shadow can be noticed.
//   glass place <in.png> <out.png> <canvas> <size> [<#rrggbb>]
//     Draws the image scaled to size x size in the middle of a canvas x canvas square, over the colour if given.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let floatInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.floatComponents.rawValue
  | CGBitmapInfo.byteOrder32Little.rawValue
let p3 = CGColorSpace(name: CGColorSpace.displayP3)!
let srgb = CGColorSpace(name: CGColorSpace.sRGB)!

func image(_ path: String) -> CGImage {
  let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil)!
  return CGImageSourceCreateImageAtIndex(src, 0, nil)!
}

// premultiplied RGBA floats in Display P3 (ictool's colour space)
func pixels(_ path: String) -> (Int, Int, [Float]) {
  let img = image(path)
  let w = img.width, h = img.height
  var buf = [Float](repeating: 0, count: w * h * 4)
  buf.withUnsafeMutableBytes { b in
    let ctx = CGContext(data: b.baseAddress, width: w, height: h, bitsPerComponent: 32, bytesPerRow: w * 16,
                        space: p3, bitmapInfo: floatInfo)!
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
  }
  return (w, h, buf)
}

func write(_ img: CGImage, _ path: String) {
  let ctx = CGContext(data: nil, width: img.width, height: img.height, bitsPerComponent: 8, bytesPerRow: 0,
                      space: srgb, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.draw(img, in: CGRect(x: 0, y: 0, width: img.width, height: img.height))
  let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
  if !CGImageDestinationFinalize(dest) { fatalError("cannot write \(path)") }
}

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "matte":
  let (w, h, rb) = pixels(args[1])
  let rw = pixels(args[2]).2, eb = pixels(args[3]).2, ew = pixels(args[4]).2
  var out = [Float](repeating: 0, count: w * h * 4)
  for p in 0..<(w * h) {
    var t: Float = 0  // transmission (1 - alpha), averaged over the channels; outside the background it is 1
    for c in 0..<3 {
      let d = ew[p * 4 + c] - eb[p * 4 + c]
      t += d > 0.02 ? (rw[p * 4 + c] - rb[p * 4 + c]) / d : 1
    }
    t = min(max(t / 3, 0), 1)
    if t > 1 - 1.5 / 255 { t = 1 }  // the difference's noise floor
    for c in 0..<3 { out[p * 4 + c] = min(max(rb[p * 4 + c] - t * eb[p * 4 + c], 0), 1 - t) }
    out[p * 4 + 3] = 1 - t
  }
  var rect = CGRect(x: 0, y: 0, width: w, height: h)
  if args.count >= 10 {
    let v = args[6...9].map { Int($0)! }
    rect = CGRect(x: v[0], y: v[1], width: v[2], height: v[3])
    var edge: Float = 0
    for y in v[1]..<(v[1] + v[3]) {
      for x in v[0]..<(v[0] + v[2]) where y == v[1] || y == v[1] + v[3] - 1 || x == v[0] || x == v[0] + v[2] - 1 {
        edge = max(edge, out[(y * w + x) * 4 + 3])
      }
    }
    print("edge alpha \(Int((edge * 255).rounded()))")
  }
  let full = out.withUnsafeMutableBytes { b in
    CGContext(data: b.baseAddress, width: w, height: h, bitsPerComponent: 32, bytesPerRow: w * 16, space: p3,
              bitmapInfo: floatInfo)!.makeImage()!
  }
  write(full.cropping(to: rect)!, args[5])
case "place":
  let img = image(args[1])
  let canvas = Int(args[3])!, size = CGFloat(Int(args[4])!)
  let ctx = CGContext(data: nil, width: canvas, height: canvas, bitsPerComponent: 8, bytesPerRow: 0, space: srgb,
                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  if args.count >= 6 {
    let hex = Int(args[5].dropFirst(), radix: 16)!
    ctx.setFillColor(CGColor(srgbRed: CGFloat(hex >> 16) / 255, green: CGFloat(hex >> 8 & 0xff) / 255,
                             blue: CGFloat(hex & 0xff) / 255, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: canvas, height: canvas))
  }
  ctx.interpolationQuality = .high
  let o = (CGFloat(canvas) - size) / 2
  ctx.draw(img, in: CGRect(x: o, y: o, width: size, height: size))
  write(ctx.makeImage()!, args[2])
default:
  fatalError("usage: glass matte|place ...")
}
