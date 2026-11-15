import AppKit
let destination = CommandLine.arguments[1]
try FileManager.default.createDirectory(atPath: destination, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        let image = NSImage(size: NSSize(width: pixels, height: pixels))
        image.lockFocus()
        let s = CGFloat(pixels) / 1024
        NSAffineTransform().concat()
        let transform = NSAffineTransform(); transform.scale(by: s); transform.concat()
        NSColor(calibratedRed: 0.055, green: 0.09, blue: 0.14, alpha: 1).setFill()
        NSBezierPath(roundedRect: NSRect(x: 36, y: 36, width: 952, height: 952), xRadius: 212, yRadius: 212).fill()
        let track = NSBezierPath()
        track.move(to: NSPoint(x: 272, y: 280)); track.curve(to: NSPoint(x: 242, y: 698), controlPoint1: NSPoint(x: 140, y: 412), controlPoint2: NSPoint(x: 154, y: 600))
        track.curve(to: NSPoint(x: 690, y: 748), controlPoint1: NSPoint(x: 330, y: 798), controlPoint2: NSPoint(x: 548, y: 860))
        track.curve(to: NSPoint(x: 732, y: 420), controlPoint1: NSPoint(x: 870, y: 606), controlPoint2: NSPoint(x: 888, y: 472))
        track.curve(to: NSPoint(x: 542, y: 454), controlPoint1: NSPoint(x: 638, y: 396), controlPoint2: NSPoint(x: 622, y: 566))
        track.curve(to: NSPoint(x: 272, y: 280), controlPoint1: NSPoint(x: 422, y: 282), controlPoint2: NSPoint(x: 362, y: 182))
        track.lineWidth = 80; track.lineCapStyle = .round; track.lineJoinStyle = .round
        NSColor(calibratedRed: 0.25, green: 0.91, blue: 0.72, alpha: 1).setStroke(); track.stroke()
        NSColor.white.setFill(); NSBezierPath(ovalIn: NSRect(x: 228, y: 236, width: 88, height: 88)).fill()
        image.unlockFocus()
        let rep = NSBitmapImageRep(data: image.tiffRepresentation!)!
        try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: destination + "/icon_\(size)x\(size)\(scale == 2 ? "@2x" : "").png"))
    }
}
