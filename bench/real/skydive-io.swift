// Helper for the bench's Skydive and Opensky arms (macOS): reads the agent's own windows and clicks its field.
//   skydive-io windows [OWNER]    the on-screen windows of OWNER (default Skydive): id x y w h (points)
//   skydive-io ocr FILE.png       the text in an image, one line per piece (the bench captures each Skydive window alone)
//   skydive-io click X Y          a left click at X,Y (points)
import AppKit
import Foundation
import Vision

func ownWindows(_ owner: String) -> [(id: Int, rect: CGRect)] {
	let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
	return list.compactMap { w in
		guard (w[kCGWindowOwnerName as String] as? String) == owner,
			let id = w[kCGWindowNumber as String] as? Int,
			let b = w[kCGWindowBounds as String] as? [String: CGFloat],
			let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.width > 4, r.height > 4 else { return nil }
		return (id, r)
	}
}

func recognise(_ cg: CGImage) -> [String] {
	let req = VNRecognizeTextRequest()
	req.recognitionLevel = .accurate
	req.usesLanguageCorrection = false
	try? VNImageRequestHandler(cgImage: cg).perform([req])
	return (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }
}

/** The smallest rectangle holding every pixel the window drew (alpha above zero), in image pixels. */
func drawnBounds(_ img: CGImage) -> CGRect? {
	let w = img.width, h = img.height
	guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
		space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue), let data = ctx.data else { return nil }
	ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
	let px = data.bindMemory(to: UInt8.self, capacity: w * h * 4)
	var minX = w, minY = h, maxX = -1, maxY = -1
	for y in 0..<h {
		let row = y * w * 4
		for x in 0..<w where px[row + x * 4 + 3] > 8 {
			minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
		}
	}
	// The bitmap's first row in memory is the image's top row, the same top-left origin cropping(to:) takes
	return maxX < 0 ? nil : CGRect(x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1)
}

/**
 * A window captured alone is transparent around what it draws (Skydive's overlay: a small caption on a full-screen,
 * otherwise empty window). Vision reads little there: nothing at all over transparency, or a caption's "27.0" as
 * "270" when it's a speck in a 5K image. So the drawn part is cut out, enlarged up to 3x onto opaque grey, and read
 * both ways, returning every line either reading found.
 */
func ocr(_ path: String) -> [String] {
	guard let img = NSImage(contentsOfFile: path), var raw = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return [] }
	if let box = drawnBounds(raw), let cut = raw.cropping(to: box.insetBy(dx: -12, dy: -12).intersection(CGRect(x: 0, y: 0, width: raw.width, height: raw.height))) {
		raw = cut
	}
	var lines = recognise(raw)
	let scale = max(1.0, min(3.0, 4000.0 / Double(max(raw.width, raw.height))))
	let W = Int(Double(raw.width) * scale), H = Int(Double(raw.height) * scale)
	if let ctx = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: 0,
		space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) {
		ctx.interpolationQuality = .high
		ctx.setFillColor(CGColor(gray: 0.5, alpha: 1))
		ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))
		ctx.draw(raw, in: CGRect(x: 0, y: 0, width: W, height: H))
		if let flat = ctx.makeImage() {
			lines += recognise(flat).filter { !lines.contains($0) }
		}
	}

	return lines
}

let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "" {
case "windows":
	for w in ownWindows(args.count > 2 ? args[2] : "Skydive") { print(w.id, Int(w.rect.minX), Int(w.rect.minY), Int(w.rect.width), Int(w.rect.height)) }
case "ocr":
	for line in ocr(args[2]) { print(line) }
case "click":
	let pt = CGPoint(x: Double(args[2])!, y: Double(args[3])!)
	for t in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
		CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
		usleep(40_000)
	}
default:
	FileHandle.standardError.write("usage: skydive-io windows [OWNER] | ocr FILE | click X Y\n".data(using: .utf8)!)
	exit(2)
}
