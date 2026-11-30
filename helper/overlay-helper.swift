// overlay-helper: an on-screen overlay that shows what computer-use-mcp is doing, for people
// watching live or in a screen recording (macOS).
//
// Built by `npm run build` (scripts/build-helper.mjs) into dist/bin/overlay-helper. The server
// starts it on first use and writes one JSON command per line on stdin. The helper writes one line,
// "ready", once its window is on screen; nothing else is written back, so sending never waits on it.
// It exits when stdin closes (the server went away).
//
// It draws in one transparent, borderless, click-through window over the main display, above
// everything (full-screen apps and all spaces included), and never takes focus.
//
// Commands (coordinates are global logical points, top-left origin, like CGEvent):
//   move {x, y, ms}                 glide the agent cursor there, eased, over ms
//   path {points: [[x, y], ...], ms} glide the agent cursor along a path (a drag)
//   click {x, y, button?, count?}   click ripple there (the cursor jumps there if it isn't)
//   box {x, y, w, h}                briefly outline a found element
//   key {text}                      key HUD: show a key or combo ("⌘L")
//   type {text, ms}                 key HUD: show typed text, revealed over ms
//   caption {text, ttl?, step?, total?, tone?}
//                                   the narration: a plain-language sentence in a large pill, with
//                                   "Step 4 of 5" and a progress bar when step/total are given; tone
//                                   "done" or "failed" colours an outcome; "" hides it; ttl seconds then fades
//   goal {text, ttl?}               the goal banner at the top; "" hides it
//   hide                            fade everything out
//
// The banner, narration and key HUD are laid out over the frontmost app's window (the banner just
// above it and the narration just below it when there is room, else inside its top and bottom
// edges), so a recording of that window has them in frame; with no such window, over the screen.

import AppKit
import QuartzCore

let accent = NSColor(calibratedRed: 1.0, green: 0.27, blue: 0.55, alpha: 1)  // hot pink: unlike any system pointer
let doneColour = NSColor(calibratedRed: 0.2, green: 0.82, blue: 0.4, alpha: 1)
let failedColour = NSColor(calibratedRed: 1.0, green: 0.36, blue: 0.3, alpha: 1)
let panelColour = NSColor(calibratedWhite: 0.06, alpha: 0.9)

/// Sizes of the text elements, in points (a 1280-wide recording of a ~1300-point window keeps them about this size)
let captionFontSize: CGFloat = 34
let stepFontSize: CGFloat = 19
let goalFontSize: CGFloat = 26
let hudFontSize: CGFloat = 21

func num(_ v: Any?) -> CGFloat? {
	if let d = v as? Double { return CGFloat(d) }
	if let i = v as? Int { return CGFloat(i) }
	return nil
}

final class Overlay {
	let window: NSWindow
	let host = CALayer()
	/// Everything is drawn in here. AppKit manages the hosting view's own layer (and resets its
	/// geometryFlipped to match the view), so the flip lives on this sublayer instead.
	let root = CALayer()
	let cursor = CAShapeLayer()
	let hud = CATextLayer()
	let hudBack = CALayer()
	let caption = CATextLayer()
	let captionBack = CALayer()
	let stepLabel = CATextLayer()
	let progressTrack = CALayer()
	let progressFill = CALayer()
	let goal = CATextLayer()
	let goalBack = CALayer()
	/// Where the caption pill's top edge is, for the key HUD to sit above it
	var captionTop: CGFloat?
	var goalTimer: Timer?
	let size: CGSize
	var cursorAt: CGPoint?
	var hudText = ""
	var hudTimer: Timer?
	var typeTimer: Timer?
	var captionTimer: Timer?
	var idleTimer: Timer?
	let scale: CGFloat

	init(screen: NSScreen) {
		size = screen.frame.size
		scale = screen.backingScaleFactor
		window = NSWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
		window.isOpaque = false
		window.backgroundColor = .clear
		window.hasShadow = false
		window.ignoresMouseEvents = true
		window.level = .screenSaver
		window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
		window.isReleasedWhenClosed = false
		window.setAccessibilityElement(false)

		let view = NSView(frame: NSRect(origin: .zero, size: size))
		// Layer-hosting: set the layer before wantsLayer, so AppKit leaves its contents to us
		view.layer = host
		view.wantsLayer = true
		view.setAccessibilityElement(false)
		host.frame = CGRect(origin: .zero, size: size)
		root.frame = host.bounds
		// Top-left origin, so layer positions are the same numbers as the server's coordinates
		root.isGeometryFlipped = true
		host.addSublayer(root)
		window.contentView = view

		// The agent cursor: a pink arrow with a white outline and a soft glow, tip at the layer's origin
		let arrow = CGMutablePath()
		arrow.move(to: CGPoint(x: 0, y: 0))
		arrow.addLine(to: CGPoint(x: 0, y: 26))
		arrow.addLine(to: CGPoint(x: 7, y: 20))
		arrow.addLine(to: CGPoint(x: 12, y: 31))
		arrow.addLine(to: CGPoint(x: 17, y: 29))
		arrow.addLine(to: CGPoint(x: 12, y: 18))
		arrow.addLine(to: CGPoint(x: 21, y: 18))
		arrow.closeSubpath()
		cursor.path = arrow
		cursor.fillColor = accent.cgColor
		cursor.strokeColor = NSColor.white.cgColor
		cursor.lineWidth = 2
		cursor.lineJoin = .round
		cursor.shadowColor = accent.cgColor
		cursor.shadowOpacity = 0.9
		cursor.shadowRadius = 8
		cursor.shadowOffset = .zero
		cursor.bounds = CGRect(x: 0, y: 0, width: 24, height: 32)
		cursor.anchorPoint = .zero
		cursor.opacity = 0
		cursor.contentsScale = scale
		cursor.zPosition = 10

		// The key HUD: secondary, small and monospaced
		hudBack.backgroundColor = NSColor(calibratedWhite: 0.08, alpha: 0.72).cgColor
		hudBack.cornerRadius = 10
		hudBack.borderColor = NSColor(calibratedWhite: 1, alpha: 0.35).cgColor
		hudBack.borderWidth = 1
		style(hud, font: NSFont.monospacedSystemFont(ofSize: hudFontSize, weight: .medium), in: hudBack)
		hud.truncationMode = .start
		hud.foregroundColor = NSColor(calibratedWhite: 0.92, alpha: 1).cgColor

		// The narration: large, high contrast, with the step count and a progress bar
		captionBack.backgroundColor = panelColour.cgColor
		captionBack.cornerRadius = 18
		captionBack.borderColor = accent.cgColor
		captionBack.borderWidth = 3
		captionBack.shadowColor = NSColor.black.cgColor
		captionBack.shadowOpacity = 0.5
		captionBack.shadowRadius = 12
		captionBack.shadowOffset = .zero
		style(caption, font: NSFont.systemFont(ofSize: captionFontSize, weight: .semibold), in: captionBack)
		caption.isWrapped = true
		caption.truncationMode = .end
		style(stepLabel, font: NSFont.systemFont(ofSize: stepFontSize, weight: .bold), in: captionBack)
		stepLabel.foregroundColor = accent.cgColor
		progressTrack.backgroundColor = NSColor(calibratedWhite: 1, alpha: 0.18).cgColor
		progressTrack.cornerRadius = 3
		progressFill.backgroundColor = accent.cgColor
		progressFill.cornerRadius = 3
		progressFill.anchorPoint = .zero
		progressTrack.addSublayer(progressFill)
		captionBack.addSublayer(progressTrack)

		// The goal banner
		goalBack.backgroundColor = panelColour.cgColor
		goalBack.cornerRadius = 14
		goalBack.borderColor = NSColor(calibratedWhite: 1, alpha: 0.85).cgColor
		goalBack.borderWidth = 2
		goalBack.shadowColor = NSColor.black.cgColor
		goalBack.shadowOpacity = 0.5
		goalBack.shadowRadius = 10
		goalBack.shadowOffset = .zero
		style(goal, font: NSFont.systemFont(ofSize: goalFontSize, weight: .semibold), in: goalBack)
		goal.isWrapped = true
		goal.truncationMode = .end

		for back in [hudBack, captionBack, goalBack] {
			back.opacity = 0
			back.zPosition = 5
			root.addSublayer(back)
		}

		root.addSublayer(cursor)
		window.orderFrontRegardless()
	}

	func style(_ text: CATextLayer, font: NSFont, in back: CALayer) {
		text.font = font
		text.fontSize = font.pointSize
		text.foregroundColor = NSColor.white.cgColor
		text.alignmentMode = .center
		text.contentsScale = scale
		back.addSublayer(text)
	}

	func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y) }

	/// The usable part of the screen (below the menu bar, above the Dock), top-left origin.
	var usable: CGRect {
		guard let screen = NSScreen.screens.first else { return CGRect(origin: .zero, size: size) }
		let v = screen.visibleFrame
		return CGRect(x: v.minX - screen.frame.minX, y: screen.frame.maxY - v.maxY, width: v.width, height: v.height)
	}

	/// The frontmost app's front window on this screen (top-left origin), if it is big enough to
	/// hold the captions; else the usable screen.
	func area() -> CGRect {
		let screenRect = usable
		guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
		      let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
			return screenRect
		}

		for w in list {
			guard (w[kCGWindowOwnerPID as String] as? Int32) == pid, (w[kCGWindowLayer as String] as? Int) == 0,
			      let bounds = w[kCGWindowBounds as String] as? NSDictionary,
			      let r = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { continue }
			let visible = r.intersection(screenRect)
			if visible.width >= 480 && visible.height >= 320 { return visible }
		}

		return screenRect
	}

	/// The size `text` takes in `font`, wrapped at `maxWidth`, at most `lines` lines.
	func measure(_ text: String, font: NSFont, maxWidth: CGFloat, lines: Int) -> CGSize {
		let r = (text as NSString).boundingRect(with: NSSize(width: maxWidth, height: .greatestFiniteMagnitude),
		                                       options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: [.font: font])
		let lineHeight = ceil(font.ascender - font.descender + font.leading) + 2
		return CGSize(width: min(maxWidth, ceil(r.width) + 2), height: min(ceil(r.height), lineHeight * CGFloat(lines)))
	}

	/// Where the agent cursor is now (mid-glide too), or the real pointer's position the first time.
	func currentCursor() -> CGPoint {
		if let presented = cursor.presentation()?.position, cursorAt != nil { return presented }
		if let cursorAt { return cursorAt }
		let m = NSEvent.mouseLocation
		let top = NSScreen.screens.first?.frame.maxY ?? size.height
		return CGPoint(x: m.x, y: top - m.y)
	}

	func showCursor() {
		idleTimer?.invalidate()
		if cursor.opacity < 1 {
			fade(cursor, to: 1, duration: 0.12)
		}

		// The cursor stays while the agent is busy and fades once it's been idle a while
		idleTimer = Timer.scheduledTimer(withTimeInterval: 6, repeats: false) { [weak self] _ in
			guard let self else { return }
			self.fade(self.cursor, to: 0, duration: 0.6)
		}
	}

	func fade(_ layer: CALayer, to opacity: Float, duration: Double) {
		let from = layer.presentation()?.opacity ?? layer.opacity
		layer.removeAnimation(forKey: "fade")
		layer.opacity = opacity
		let a = CABasicAnimation(keyPath: "opacity")
		a.fromValue = from
		a.toValue = opacity
		a.duration = duration
		layer.add(a, forKey: "fade")
	}

	func move(to target: CGPoint, ms: Double) {
		let from = currentCursor()
		showCursor()
		cursor.removeAnimation(forKey: "move")
		CATransaction.begin()
		CATransaction.setDisableActions(true)
		cursor.position = target
		CATransaction.commit()
		cursorAt = target
		guard ms > 0, hypot(target.x - from.x, target.y - from.y) > 1 else { return }
		let a = CABasicAnimation(keyPath: "position")
		a.fromValue = NSValue(point: from)
		a.toValue = NSValue(point: target)
		a.duration = ms / 1000
		a.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
		cursor.add(a, forKey: "move")
	}

	func path(_ points: [CGPoint], ms: Double) {
		guard let last = points.last else { return }
		let from = currentCursor()
		showCursor()
		cursor.removeAnimation(forKey: "move")
		CATransaction.begin()
		CATransaction.setDisableActions(true)
		cursor.position = last
		CATransaction.commit()
		cursorAt = last
		guard ms > 0 else { return }
		let a = CAKeyframeAnimation(keyPath: "position")
		a.values = ([from] + points).map { NSValue(point: $0) }
		a.duration = ms / 1000
		a.calculationMode = .linear
		cursor.add(a, forKey: "move")
	}

	func click(at p: CGPoint, button: String, count: Int) {
		if cursorAt.map({ hypot($0.x - p.x, $0.y - p.y) > 1 }) ?? true {
			move(to: p, ms: 0)
		}
		showCursor()
		let colour = button == "right" ? NSColor.systemBlue : (button == "middle" ? NSColor.systemGreen : accent)
		for n in 0..<max(1, min(3, count)) {
			let ring = CAShapeLayer()
			let r: CGFloat = 26
			ring.path = CGPath(ellipseIn: CGRect(x: -r, y: -r, width: r * 2, height: r * 2), transform: nil)
			ring.position = p
			ring.fillColor = colour.withAlphaComponent(0.25).cgColor
			ring.strokeColor = colour.cgColor
			ring.lineWidth = 4
			ring.opacity = 0
			ring.contentsScale = scale
			ring.zPosition = 8
			root.addSublayer(ring)
			let begin = CACurrentMediaTime() + (Double(n) * 0.14)
			let grow = CABasicAnimation(keyPath: "transform.scale")
			grow.fromValue = 0.3
			grow.toValue = 1.6
			let fadeOut = CABasicAnimation(keyPath: "opacity")
			fadeOut.fromValue = 1
			fadeOut.toValue = 0
			let group = CAAnimationGroup()
			group.animations = [grow, fadeOut]
			group.duration = 0.6
			group.beginTime = begin
			group.timingFunction = CAMediaTimingFunction(name: .easeOut)
			group.fillMode = .backwards
			ring.add(group, forKey: "ripple")
			DispatchQueue.main.asyncAfter(deadline: .now() + 0.8 + (Double(n) * 0.14)) { ring.removeFromSuperlayer() }
		}
	}

	func box(_ rect: CGRect) {
		let outline = CAShapeLayer()
		let padded = rect.insetBy(dx: -4, dy: -4)
		outline.path = CGPath(roundedRect: padded, cornerWidth: 6, cornerHeight: 6, transform: nil)
		outline.fillColor = accent.withAlphaComponent(0.12).cgColor
		outline.strokeColor = accent.cgColor
		outline.lineWidth = 3
		outline.contentsScale = scale
		outline.zPosition = 7
		outline.opacity = 0
		root.addSublayer(outline)
		let a = CAKeyframeAnimation(keyPath: "opacity")
		a.values = [0, 1, 1, 0]
		a.keyTimes = [0, 0.12, 0.75, 1]
		a.duration = 1.0
		outline.add(a, forKey: "flash")
		DispatchQueue.main.asyncAfter(deadline: .now() + 1.1) { outline.removeFromSuperlayer() }
	}

	/// Replace a text layer's string at once (implicitly it would cross-fade over 0.25 s).
	func setText(_ layer: CATextLayer, _ text: String) {
		CATransaction.begin()
		CATransaction.setDisableActions(true)
		layer.string = text
		CATransaction.commit()
	}

	/// Lay the key HUD out: one line, centred over the area, just above the narration (or where it would be).
	func layoutHud() {
		let font = NSFont.monospacedSystemFont(ofSize: hudFontSize, weight: .medium)
		let a = area()
		let raw = (hud.string as? String) ?? ""
		let width = min(a.width - 40, (raw as NSString).size(withAttributes: [.font: font]).width + 28)
		let height = hudFontSize * 1.3 + 14
		let bottom = (captionBack.opacity > 0 ? captionTop : nil) ?? (captionY(in: a, height: 120) )
		CATransaction.begin()
		CATransaction.setDisableActions(true)
		hudBack.frame = CGRect(x: a.midX - width / 2, y: bottom - height - 12, width: width, height: height)
		hud.frame = CGRect(x: 14, y: 7, width: width - 28, height: height - 14)
		CATransaction.commit()
	}

	/// Top of a narration pill `height` tall: just below the area if there's room above the Dock, else inside its bottom edge.
	func captionY(in a: CGRect, height: CGFloat) -> CGFloat {
		let below = usable.maxY - a.maxY
		return below >= height + 20 ? a.maxY + 10 : a.maxY - height - 18
	}

	func showHud(_ text: String, hold: Double = 1.1) {
		setText(hud, text)
		layoutHud()
		if hudBack.opacity < 1 {
			fade(hudBack, to: 1, duration: 0.1)
		}
		hudTimer?.invalidate()
		hudTimer = Timer.scheduledTimer(withTimeInterval: hold, repeats: false) { [weak self] _ in
			guard let self else { return }
			self.fade(self.hudBack, to: 0, duration: 0.35)
			self.hudText = ""
			self.hudTarget = ""
		}
	}

	/// What the HUD will read once any typing reveal finishes; whether it ended with a key.
	var hudTarget = ""
	var hudEndsWithKey = false

	/// Stop a typing reveal partway, showing all of it.
	func finishReveal() {
		typeTimer?.invalidate()
		if hudBack.opacity > 0 { hudText = hudTarget } else { hudText = ""; hudTarget = "" }
	}

	/// Keys and typed text pile up on one line while the HUD is showing ("⌘L  https://…↩"), so a
	/// quick key isn't wiped by the text typed right after it.
	func clip(_ s: String) -> String { s.count > 60 ? "…" + String(s.suffix(59)) : s }

	func key(_ text: String) {
		finishReveal()
		hudText = hudText.isEmpty ? text : hudText + "  " + text
		hudTarget = hudText
		hudEndsWithKey = true
		showHud(clip(hudText))
	}

	/// Reveal typed text a few characters at a time over `ms`, as it's being typed.
	func type(_ text: String, ms: Double) {
		finishReveal()
		let chars = Array(text)
		guard !chars.isEmpty else { return }
		let base = hudText.isEmpty ? "" : hudText + (hudEndsWithKey ? "  " : "")
		hudTarget = base + text
		hudEndsWithKey = false
		let ticks = max(1, min(chars.count, Int(ms / 30)))
		var tick = 0
		let reveal = { [weak self] in
			guard let self else { return }
			tick += 1
			let n = Int((Double(chars.count) * Double(tick) / Double(ticks)).rounded(.up))
			self.hudText = base + String(chars.prefix(n))
			self.showHud(self.clip(self.hudText))
		}
		reveal()
		if ticks > 1 {
			typeTimer = Timer.scheduledTimer(withTimeInterval: ms / 1000 / Double(ticks), repeats: true) { timer in
				reveal()
				if tick >= ticks { timer.invalidate() }
			}
		}
	}

	func caption(_ text: String, ttl: Double?, step: Int?, total: Int?, tone: String?) {
		captionTimer?.invalidate()
		if text.isEmpty {
			fade(captionBack, to: 0, duration: 0.3)
			return
		}

		let a = area()
		let colour = tone == "done" ? doneColour : (tone == "failed" ? failedColour : accent)
		let header: String? = {
			if tone == "done" { return "✓ Finished" }
			if tone == "failed" { return "✗ Stopped" }
			if let step, let total, total > 0 { return "Step \(step) of \(total)" }
			return nil
		}()
		let fraction: CGFloat? = {
			if tone == "done" { return 1 }
			if let step, let total, total > 0 { return CGFloat(step) / CGFloat(total) }
			return nil
		}()

		let font = NSFont.systemFont(ofSize: captionFontSize, weight: .semibold)
		let padX: CGFloat = 30
		let maxText = min(a.width - 40, 1100) - padX * 2
		let textSize = measure(text, font: font, maxWidth: maxText, lines: 2)
		let headerHeight: CGFloat = header == nil ? 0 : stepFontSize * 1.3 + 4
		let barHeight: CGFloat = fraction == nil ? 0 : 6 + 12
		let width = max(textSize.width, header == nil ? 0 : 260) + padX * 2
		let height = 16 + headerHeight + textSize.height + barHeight + 18
		let top = captionY(in: a, height: height)

		CATransaction.begin()
		CATransaction.setDisableActions(true)
		captionBack.frame = CGRect(x: a.midX - width / 2, y: top, width: width, height: height)
		captionBack.borderColor = colour.cgColor
		stepLabel.string = header ?? ""
		stepLabel.foregroundColor = colour.cgColor
		stepLabel.frame = CGRect(x: padX, y: 16, width: width - padX * 2, height: headerHeight)
		caption.string = text
		caption.frame = CGRect(x: padX, y: 16 + headerHeight, width: width - padX * 2, height: textSize.height)
		progressTrack.isHidden = fraction == nil
		progressTrack.frame = CGRect(x: padX, y: height - 18 - 6, width: width - padX * 2, height: 6)
		progressFill.backgroundColor = colour.cgColor
		CATransaction.commit()
		// The bar grows to its new length
		progressFill.bounds = CGRect(x: 0, y: 0, width: (width - padX * 2) * (fraction ?? 0), height: 6)
		progressFill.position = .zero
		captionTop = top

		if captionBack.opacity < 1 {
			fade(captionBack, to: 1, duration: 0.15)
		}
		if hudBack.opacity > 0 { layoutHud() }
		if let ttl {
			captionTimer = Timer.scheduledTimer(withTimeInterval: ttl, repeats: false) { [weak self] _ in
				guard let self else { return }
				self.fade(self.captionBack, to: 0, duration: 0.4)
			}
		}
	}

	func setGoal(_ text: String, ttl: Double?) {
		goalTimer?.invalidate()
		if text.isEmpty {
			fade(goalBack, to: 0, duration: 0.3)
			return
		}

		let a = area()
		let font = NSFont.systemFont(ofSize: goalFontSize, weight: .semibold)
		let padX: CGFloat = 26
		let textSize = measure(text, font: font, maxWidth: min(a.width - 40, 1100) - padX * 2, lines: 2)
		let width = textSize.width + padX * 2
		let height = textSize.height + 26
		// Just above the area if there's room below the menu bar, else inside its top edge
		let above = a.minY - usable.minY
		let top = above >= height + 16 ? a.minY - height - 8 : a.minY + 12
		CATransaction.begin()
		CATransaction.setDisableActions(true)
		goalBack.frame = CGRect(x: a.midX - width / 2, y: top, width: width, height: height)
		goal.string = text
		goal.frame = CGRect(x: padX, y: 13, width: textSize.width, height: textSize.height)
		CATransaction.commit()
		if goalBack.opacity < 1 {
			fade(goalBack, to: 1, duration: 0.2)
		}
		if let ttl {
			goalTimer = Timer.scheduledTimer(withTimeInterval: ttl, repeats: false) { [weak self] _ in
				guard let self else { return }
				self.fade(self.goalBack, to: 0, duration: 0.5)
			}
		}
	}

	func hide() {
		for layer in [cursor, hudBack, captionBack, goalBack] {
			fade(layer, to: 0, duration: 0.3)
		}
	}

	func handle(_ req: [String: Any]) {
		switch req["cmd"] as? String ?? "" {
		case "move":
			guard let x = num(req["x"]), let y = num(req["y"]) else { return }
			move(to: point(x, y), ms: Double(num(req["ms"]) ?? 200))
		case "path":
			let points = (req["points"] as? [[Any]] ?? []).compactMap { p -> CGPoint? in
				guard p.count == 2, let x = num(p[0]), let y = num(p[1]) else { return nil }
				return point(x, y)
			}
			path(points, ms: Double(num(req["ms"]) ?? 300))
		case "click":
			guard let x = num(req["x"]), let y = num(req["y"]) else { return }
			click(at: point(x, y), button: req["button"] as? String ?? "left", count: req["count"] as? Int ?? 1)
		case "box":
			guard let x = num(req["x"]), let y = num(req["y"]), let w = num(req["w"]), let h = num(req["h"]) else { return }
			box(CGRect(x: x, y: y, width: w, height: h))
		case "key":
			key(req["text"] as? String ?? "")
		case "type":
			type(req["text"] as? String ?? "", ms: Double(num(req["ms"]) ?? 0))
		case "caption":
			caption(req["text"] as? String ?? "", ttl: (num(req["ttl"])).map(Double.init),
			        step: req["step"] as? Int, total: req["total"] as? Int, tone: req["tone"] as? String)
		case "goal":
			setGoal(req["text"] as? String ?? "", ttl: (num(req["ttl"])).map(Double.init))
		case "hide":
			hide()
		default:
			break
		}
	}
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
guard let mainScreen = NSScreen.screens.first else {
	FileHandle.standardError.write("overlay-helper: no screen\n".data(using: .utf8)!)
	exit(1)
}

let overlay = Overlay(screen: mainScreen)

let reader = Thread {
	while let line = readLine(strippingNewline: true) {
		guard let data = line.data(using: .utf8),
		      let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
		DispatchQueue.main.async { overlay.handle(req) }
	}
	exit(0)
}
reader.start()
// Tell the server once the window has been drawn, so the first call's events aren't shown into a
// window that isn't on screen yet
DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
	FileHandle.standardOutput.write("ready\n".data(using: .utf8)!)
}
app.run()
