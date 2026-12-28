// perception-helper: image-free perception for computer-use-mcp on macOS.
//
// Built by `npm run build` (scripts/build-helper.sh) into dist/bin/perception-helper. It is a
// long-lived process: the server writes one JSON request per line on stdin and reads one JSON
// reply per line on stdout, so each call costs an IPC round trip rather than a process spawn.
//
//   request:  {"id": N, "cmd": "...", ...args}
//   reply:    {"id": N, "result": {...}}  or  {"id": N, "error": "...", "code": "..."}
//
// Commands (all coordinates are global logical points, top-left origin, like CGEvent):
//   preflight                       {"accessibility": Bool, "screen_capture": Bool}
//   tree {app?, window?, maxDepth, maxNodes} {"walk", "app", "pid", "window": {title, x, y, w, h}|null,
//                                    "nodes": [{i, p, d, role, sub?, title?, desc?, value?, ph?,
//                                    en, foc?, x, y, w, h}], "truncated": Bool}
//                                   Walks the focused window of `app` (or of the frontmost app), or
//                                   the first whose title contains `window`.
//   activate {app, window?}         bring the app to the front, that window raised ->
//                                   {"app", "title", "front": Bool, "window"?: {x, y, w, h}}
//   press {walk, i}                 AXPress the node `i` of tree `walk` -> {"pressed": Bool, "err"?: Int}
//   hittest {walk, i, x, y}         {"ok": Bool, "hit"?: "role \"label\" (App)"}: whether a click at
//                                   (x, y) lands on node `i` (or inside it), else what covers it
//   ocr {x, y, w, h, fast?}         {"lines": [{text, conf, x, y, w, h}], "ms_capture", "ms_ocr"}
//   ocrfind {x, y, w, h, text, fast?} like ocr, but each line containing `text` also gets the
//                                   box of that substring as {mx, my, mw, mh}
//   thumb {x, y, w, h, maxw, rgb?}  grey thumbnail for change detection: {"w", "h", "gray": base64}; with rgb: true, {"w", "h", "rgb"} (3 bytes a pixel)
//   pixel {x, y}                    {"hex": "#rrggbb"} in sRGB
//   menus {app?}                    the commands of the app's menu bar, read without opening a menu:
//                                   {"walk", "app", "pid", "complete": Bool, "commands": [{i, path: ["File"],
//                                   title, en, key?}]}; press {walk, i} presses one
//   sysprompt                       {"prompt"?: "SecurityAgent"}: a password or permission prompt of
//                                   macOS on screen, by the process that shows it
//   input {ops}                     post input events in order, from this long-lived process (no
//                                   process start per call, so a game loop can steer every frame):
//                                   ["rel", dx, dy] relative mouse motion, carried only in the delta
//                                   fields at the cursor's position (what a game holding the mouse
//                                   reads); ["key", keycode, down]; ["sleep", ms] -> {"sent": N}
//
// Any request may carry "exclude": pid, the overlay helper's process: screen captures (ocr, ocrfind,
// thumb, pixel) then leave that process's windows out, so the overlay is never read as screen content.
//
// Errors carry a code: "no_accessibility", "no_screen_capture", "no_app", "no_window", "bad_request",
// "capture_failed", "stale".

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit
import Vision

struct HelperError: Error {
	let code: String
	let message: String
}

let out = FileHandle.standardOutput
let outLock = NSLock()

func emit(_ object: [String: Any]) {
	guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
	outLock.lock()
	out.write(data)
	out.write(Data([0x0A]))
	outLock.unlock()
}

func now() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }

// MARK: - Accessibility

let elementAttributes: [String] = [
	kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
	kAXValueAttribute, kAXEnabledAttribute, kAXPositionAttribute,
	kAXSizeAttribute, kAXChildrenAttribute, kAXPlaceholderValueAttribute as String,
]

func axString(_ value: AnyObject?) -> String? {
	guard let value else { return nil }
	if CFGetTypeID(value) == AXValueGetTypeID() { return nil }
	if let s = value as? String { return s.isEmpty ? nil : s }
	if CFGetTypeID(value) == CFBooleanGetTypeID() { return (value as! Bool) ? "1" : "0" }
	if let n = value as? NSNumber { return n.stringValue }
	if let a = value as? NSAttributedString { return a.string.isEmpty ? nil : a.string }
	return nil
}

func axBool(_ value: AnyObject?) -> Bool? {
	guard let value, CFGetTypeID(value) == CFBooleanGetTypeID() else { return nil }
	return value as? Bool
}

func axPoint(_ value: AnyObject?) -> CGPoint? {
	guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
	var p = CGPoint.zero
	return AXValueGetValue(value as! AXValue, .cgPoint, &p) ? p : nil
}

func axSize(_ value: AnyObject?) -> CGSize? {
	guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
	var s = CGSize.zero
	return AXValueGetValue(value as! AXValue, .cgSize, &s) ? s : nil
}

func copyAttribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
	var value: AnyObject?
	return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func requireAccessibility() throws {
	if !AXIsProcessTrusted() {
		throw HelperError(code: "no_accessibility", message: "Accessibility permission is not granted")
	}
}

/// Chromium browsers and Electron apps build their web accessibility tree only once an assistive
/// app asks for it: AXEnhancedUserInterface for Chromium (what VoiceOver sets; Chrome 158 returns
/// kAXErrorNotImplemented but honours it), AXManualAccessibility for Electron. Returns true when this
/// call switched it on, in which case the web tree takes ~2 s to appear (measured on Chrome 158).
let chromiumBundles: Set<String> = [
	"com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary",
	"org.chromium.Chromium", "com.brave.Browser", "com.microsoft.edgemac", "com.vivaldi.Vivaldi",
	"company.thebrowser.Browser", "com.operasoftware.Opera",
]
var webChecked = Set<pid_t>()
func enableWebAccessibility(_ app: AXUIElement, running: NSRunningApplication?) -> Bool {
	guard let running, !webChecked.contains(running.processIdentifier) else { return false }
	webChecked.insert(running.processIdentifier)
	let chromium = chromiumBundles.contains(running.bundleIdentifier ?? "")
	let electron = running.bundleURL.map {
		FileManager.default.fileExists(atPath: $0.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path)
	} ?? false
	if electron {
		AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
	}

	if chromium || electron, axBool(copyAttribute(app, "AXEnhancedUserInterface")) == false {
		AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
		return true
	}

	return electron
}

/// How well `query` names an app, best first: 0 its name or bundle id; 1 the same ignoring spaces
/// and case, or its executable / bundle file name ("RobloxStudio" for "Roblox Studio"); 2 a prefix
/// of its name. nil if it doesn't name it.
func appMatchRank(_ query: String, name: String?, bundle: String?, executable: String?) -> Int? {
	let lower = query.lowercased()
	let squash = { (s: String?) in (s ?? "").lowercased().filter { !$0.isWhitespace } }
	if (name ?? "").lowercased() == lower || (bundle ?? "").lowercased() == lower { return 0 }
	let q = squash(query)
	if !q.isEmpty && (squash(name) == q || squash(executable) == q) { return 1 }
	if !lower.isEmpty && (name ?? "").lowercased().hasPrefix(lower) { return 2 }
	return nil
}

/// The index of the app `query` names best among (name, bundle id, executable) triples, for the helper's own test command.
func bestApp(_ query: String, _ apps: [(String?, String?, String?)]) -> Int? {
	let ranked = apps.enumerated().compactMap { i, a in appMatchRank(query, name: a.0, bundle: a.1, executable: a.2).map { (i, $0) } }
	return ranked.min { $0.1 < $1.1 }?.0
}

func findApp(_ name: String?) throws -> (NSRunningApplication?, pid_t) {
	if let name, !name.isEmpty {
		let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy != .prohibited }
		let best = bestApp(name, apps.map { ($0.localizedName, $0.bundleIdentifier, $0.executableURL?.lastPathComponent) })
		guard let best else { throw HelperError(code: "no_app", message: "No running app named \"\(name)\"") }
		let match = apps[best]
		return (match, match.processIdentifier)
	}

	// The app that owns the menu bar. Not AX's focused application, which is a system alert
	// (UserNotificationCenter) whenever one is up, even though the user is working in another app.
	if let front = NSWorkspace.shared.frontmostApplication {
		return (front, front.processIdentifier)
	}

	let system = AXUIElementCreateSystemWide()
	var pid: pid_t = 0
	if let focused = copyAttribute(system, kAXFocusedApplicationAttribute), AXUIElementGetPid(focused as! AXUIElement, &pid) == .success {
		return (NSRunningApplication(processIdentifier: pid), pid)
	}

	throw HelperError(code: "no_app", message: "Could not tell which app is frontmost")
}

/// A real window rather than a popover or promo bubble, which Chrome reports as AXUnknown windows.
func isDocumentWindow(_ window: AXUIElement) -> Bool {
	let sub = axString(copyAttribute(window, kAXSubroleAttribute)) ?? ""
	return ["AXStandardWindow", "AXDialog", "AXSystemDialog", "AXFloatingWindow"].contains(sub)
}

/// The window to read: the one whose title contains `title`, else the focused window, unless that
/// is a bubble, in which case the main window or the first standard window.
func pickWindow(_ app: AXUIElement, appName: String, title: String?) throws -> AXUIElement {
	let windows = (copyAttribute(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []
	if let title, !title.isEmpty {
		let titled = windows.map { ($0, axString(copyAttribute($0, kAXTitleAttribute)) ?? "") }
		if let hit = titled.first(where: { $0.1.range(of: title, options: [.caseInsensitive, .diacriticInsensitive]) != nil }) {
			return hit.0
		}

		let names = titled.map { "\"\($0.1)\"" }.joined(separator: ", ")
		throw HelperError(code: "no_window", message: "\(appName) has no window titled \"\(title)\"; its windows: \(names.isEmpty ? "none" : names)")
	}

	let focused = copyAttribute(app, kAXFocusedWindowAttribute).map { $0 as! AXUIElement }
	if let focused, isDocumentWindow(focused) { return focused }
	if let main = copyAttribute(app, kAXMainWindowAttribute).map({ $0 as! AXUIElement }), isDocumentWindow(main) { return main }
	if let standard = windows.first(where: isDocumentWindow) { return standard }
	if let any = focused ?? windows.first { return any }
	throw HelperError(code: "no_window", message: "\(appName) has no open window")
}

var walks: [Int: [AXUIElement]] = [:]
var walkCounter = 0

func tree(_ req: [String: Any]) throws -> [String: Any] {
	try requireAccessibility()
	let (running, pid) = try findApp(req["app"] as? String)
	let maxDepth = req["maxDepth"] as? Int ?? 40
	let maxNodes = req["maxNodes"] as? Int ?? 5000
	let app = AXUIElementCreateApplication(pid)
	AXUIElementSetMessagingTimeout(app, 1.0)
	let justEnabled = enableWebAccessibility(app, running: running)

	let appName = running?.localizedName ?? "pid \(pid)"
	let root = try pickWindow(app, appName: appName, title: req["window"] as? String)
	let walkOnce: () -> ([[String: Any]], [AXUIElement], Bool, CGRect?) = {
		var nodes: [[String: Any]] = []
		var elements: [AXUIElement] = []
		var truncated = false
		var windowRect: CGRect?
		// Iterative DFS so the output is in document order: (element, parent index, depth)
		var stack: [(AXUIElement, Int, Int)] = [(root, -1, 0)]
		while let (element, parent, depth) = stack.popLast() {
			if nodes.count >= maxNodes {
				truncated = true
				break
			}

			var raw: CFArray?
			guard AXUIElementCopyMultipleAttributeValues(element, elementAttributes as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &raw) == .success,
			      let values = raw as [AnyObject]?, values.count == elementAttributes.count else { continue }
			let position = axPoint(values[6])
			let size = axSize(values[7])
			var rect: CGRect?
			if let position, let size { rect = CGRect(origin: position, size: size) }
			if depth == 0 { windowRect = rect }

			// Skip subtrees scrolled out of the window: Finder lists and web pages expose all their rows
			if depth > 0, let rect, let windowRect, rect.width > 0, rect.height > 0, !rect.intersects(windowRect) {
				continue
			}

			let index = nodes.count
			var node: [String: Any] = ["i": index, "p": parent, "d": depth]
			node["role"] = axString(values[0]) ?? "AXUnknown"
			if let v = axString(values[1]) { node["sub"] = v }
			if let v = axString(values[2]) { node["title"] = v }
			if let v = axString(values[3]) { node["desc"] = v }
			if let v = axString(values[4]) { node["value"] = String(v.prefix(500)) }
			if let v = axString(values[9]) { node["ph"] = v }
			node["en"] = axBool(values[5]) ?? true
			if let rect {
				node["x"] = Double(rect.origin.x)
				node["y"] = Double(rect.origin.y)
				node["w"] = Double(rect.width)
				node["h"] = Double(rect.height)
			}

			nodes.append(node)
			elements.append(element)
			if depth < maxDepth, let children = values[8] as? [AXUIElement] {
				for child in children.reversed() { stack.append((child, index, depth + 1)) }
			}
		}

		return (nodes, elements, truncated, windowRect)
	}

	var (nodes, elements, truncated, windowRect) = walkOnce()
	// Just switched web accessibility on: wait (once per app) for the page to show up in the tree
	let deadline = now() + 4000
	while justEnabled, now() < deadline, !nodes.contains(where: { ($0["role"] as? String) == "AXWebArea" }) {
		Thread.sleep(forTimeInterval: 0.2)
		(nodes, elements, truncated, windowRect) = walkOnce()
	}

	// Focus comes from the app, not each element's AXFocused: Finder and System Settings report
	// AXFocused on every sidebar cell
	if let focused = copyAttribute(app, kAXFocusedUIElementAttribute),
	   let index = elements.firstIndex(where: { CFEqual($0, focused) }) {
		nodes[index]["foc"] = true
	}

	walkCounter += 1
	walks[walkCounter] = elements
	walks.removeValue(forKey: walkCounter - 4)
	var result: [String: Any] = ["walk": walkCounter, "app": appName, "pid": Int(pid), "nodes": nodes, "truncated": truncated]
	if let windowRect {
		result["window"] = [
			"title": axString(copyAttribute(root, kAXTitleAttribute)) ?? "",
			"x": Double(windowRect.origin.x), "y": Double(windowRect.origin.y),
			"w": Double(windowRect.width), "h": Double(windowRect.height),
		]
	}

	return result
}

/// Bring an app to the front, with the window whose title contains `window` (else its focused one) raised.
func activate(_ req: [String: Any]) throws -> [String: Any] {
	try requireAccessibility()
	let (running, pid) = try findApp(req["app"] as? String)
	let app = AXUIElementCreateApplication(pid)
	AXUIElementSetMessagingTimeout(app, 1.0)
	let appName = running?.localizedName ?? "pid \(pid)"
	let window = try pickWindow(app, appName: appName, title: req["window"] as? String)
	if axBool(copyAttribute(window, kAXMinimizedAttribute)) == true {
		AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
	}

	AXUIElementPerformAction(window, kAXRaiseAction as CFString)
	AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
	running?.activate(options: [])
	var front = false
	for _ in 0..<25 where !front {
		Thread.sleep(forTimeInterval: 0.02)
		front = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
	}

	var result: [String: Any] = ["app": appName, "title": axString(copyAttribute(window, kAXTitleAttribute)) ?? "", "front": front]
	if let p = axPoint(copyAttribute(window, kAXPositionAttribute)), let s = axSize(copyAttribute(window, kAXSizeAttribute)) {
		result["window"] = ["x": Double(p.x), "y": Double(p.y), "w": Double(s.width), "h": Double(s.height)]
	}

	return result
}

func press(_ req: [String: Any]) throws -> [String: Any] {
	guard let walk = req["walk"] as? Int, let i = req["i"] as? Int else {
		throw HelperError(code: "bad_request", message: "press needs walk and i")
	}

	guard let elements = walks[walk], i >= 0, i < elements.count else {
		throw HelperError(code: "stale", message: "That element is no longer cached; run find again")
	}

	let err = AXUIElementPerformAction(elements[i], kAXPressAction as CFString)
	return err == .success ? ["pressed": true] : ["pressed": false, "err": Int(err.rawValue)]
}

// --- Menu commands ---

/// A longer menu is a list of the user's own things (history, bookmarks, fonts), not of commands.
let maxMenuItems = 60
/// A menu bar that takes longer to read is reported incomplete: with part of it missing, a name could
/// look unique that isn't.
let menuBudgetMs: Double = 1000

/// Every command of the app's menu bar (the Apple menu left out: it is the system's). Items of a closed
/// menu have no place on screen, so the window's tree never has them, but AXPress works on them as they are.
func menus(_ req: [String: Any]) throws -> [String: Any] {
	try requireAccessibility()
	let (running, pid) = try (req["pid"] as? Int).map { (NSRunningApplication(processIdentifier: pid_t($0)), pid_t($0)) } ?? findApp(req["app"] as? String)
	let app = AXUIElementCreateApplication(pid)
	AXUIElementSetMessagingTimeout(app, 0.5)
	let appName = running?.localizedName ?? "pid \(pid)"
	var commands: [[String: Any]] = []
	var elements: [AXUIElement] = []
	let deadline = now() + menuBudgetMs
	var complete = true
	let attrs = ["AXRole", "AXTitle", "AXEnabled", "AXChildren", "AXMenuItemCmdChar", "AXMenuItemCmdModifiers"] as CFArray

	func read(_ menu: AXUIElement, path: [String], depth: Int) {
		guard depth < 5, complete, let items = copyAttribute(menu, kAXChildrenAttribute) as? [AXUIElement], items.count <= maxMenuItems else { return }
		for item in items {
			guard now() < deadline else { complete = false; return }
			var raw: CFArray?
			guard AXUIElementCopyMultipleAttributeValues(item, attrs, AXCopyMultipleAttributeOptions(rawValue: 0), &raw) == .success,
			      let v = raw as [AnyObject]?, v.count == 6,
			      axString(v[0]) == "AXMenuItem", let title = axString(v[1]), !title.isEmpty else { continue }
			if let sub = (v[3] as? [AXUIElement])?.first {
				read(sub, path: path + [title], depth: depth + 1)
				continue
			}

			var command: [String: Any] = ["i": elements.count, "path": path, "title": title, "en": axBool(v[2]) ?? true]
			// Printable keys only: Delete and arrows come as control characters with a glyph instead
			if let char = axString(v[4]), let scalar = char.unicodeScalars.first, scalar.value >= 0x21, scalar.value != 0x7f {
				// AXMenuItemCmdModifiers: 1 shift, 2 option, 4 control, 8 no command
				let mods = (v[5] as? Int) ?? 0
				var key = ""
				if mods & 4 != 0 { key += "ctrl+" }
				if mods & 2 != 0 { key += "alt+" }
				if mods & 1 != 0 { key += "shift+" }
				if mods & 8 == 0 { key += "cmd+" }
				command["key"] = key + char.lowercased()
			}

			commands.append(command)
			elements.append(item)
		}
	}

	if let bar = copyAttribute(app, "AXMenuBar" as String).map({ $0 as! AXUIElement }),
	   let titles = copyAttribute(bar, kAXChildrenAttribute) as? [AXUIElement] {
		for (n, title) in titles.dropFirst().enumerated() {
			guard complete, let name = axString(copyAttribute(title, kAXTitleAttribute)), !name.isEmpty,
			      let menu = (copyAttribute(title, kAXChildrenAttribute) as? [AXUIElement])?.first else { continue }
			// The app menu's only submenu is Services: other apps' commands, not this one's
			read(menu, path: [name], depth: n == 0 ? 4 : 0)
		}
	} else {
		complete = false
	}

	walkCounter += 1
	walks[walkCounter] = elements
	walks.removeValue(forKey: walkCounter - 4)
	return ["walk": walkCounter, "app": appName, "pid": Int(pid), "complete": complete, "commands": commands]
}

// --- System prompts ---

/// Processes whose windows are macOS's password, permission, Gatekeeper and log-in prompts. Those are
/// the person's to answer; the server neither clicks nor types while one is on screen.
let promptOwners: Set<String> = [
	"com.apple.securityagent", "com.apple.tcc.authorizationpromptservice", "com.apple.usernotificationcenter",
	"com.apple.coreservices.uiagent", "com.apple.localauthentication.uiagent",
	"com.apple.accessibility.universalaccessauthwarn", "com.apple.loginwindow",
]
/// The same by process name: one running as another user has no bundle id to read.
let promptNames: Set<String> = [
	"securityagent", "authorizationpromptservice", "usernotificationcenter", "coreservicesuiagent",
	"coreautha", "universalaccessauthwarn", "loginwindow",
]

func sysprompt() -> [String: Any] {
	let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
	for w in windows {
		let b = w[kCGWindowBounds as String] as? [String: Double] ?? [:]
		guard (b["Width"] ?? 0) >= 100, (b["Height"] ?? 0) >= 60, (w[kCGWindowAlpha as String] as? Double ?? 1) > 0 else { continue }
		let pid = w[kCGWindowOwnerPID as String] as? pid_t ?? 0
		let name = w[kCGWindowOwnerName as String] as? String
		let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
		if bundle.map({ promptOwners.contains($0.lowercased()) }) == true || name.map({ promptNames.contains($0.lowercased()) }) == true {
			return ["prompt": name ?? bundle ?? "a system prompt"]
		}
	}

	return [:]
}

/// Is node `i` of tree `walk` what a click at (x, y) would land on? True when the element the
/// system hit-tests there is the node or one of its descendants; otherwise names what covers it.
func hittest(_ req: [String: Any]) throws -> [String: Any] {
	guard let walk = req["walk"] as? Int, let i = req["i"] as? Int,
	      let x = req["x"] as? Double ?? (req["x"] as? Int).map(Double.init),
	      let y = req["y"] as? Double ?? (req["y"] as? Int).map(Double.init) else {
		throw HelperError(code: "bad_request", message: "hittest needs walk, i, x, y")
	}

	guard let elements = walks[walk], i >= 0, i < elements.count else {
		throw HelperError(code: "stale", message: "That element is no longer cached; run find again")
	}

	let system = AXUIElementCreateSystemWide()
	var hit: AXUIElement?
	guard AXUIElementCopyElementAtPosition(system, Float(x), Float(y), &hit) == .success, let hit else {
		return ["ok": false, "hit": "nothing"]
	}

	var cursor: AXUIElement? = hit
	for _ in 0..<15 {
		guard let current = cursor else { break }
		if CFEqual(current, elements[i]) { return ["ok": true] }
		cursor = copyAttribute(current, kAXParentAttribute).map { $0 as! AXUIElement }
	}

	var pid: pid_t = 0
	AXUIElementGetPid(hit, &pid)
	let role = axString(copyAttribute(hit, kAXRoleAttribute)) ?? "element"
	let label = axString(copyAttribute(hit, kAXTitleAttribute)) ?? axString(copyAttribute(hit, kAXDescriptionAttribute)) ?? axString(copyAttribute(hit, kAXValueAttribute)) ?? ""
	let app = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "pid \(pid)"
	return ["ok": false, "hit": "\(role.replacingOccurrences(of: "AX", with: "").lowercased()) \"\(label.prefix(60))\" (\(app))"]
}

// MARK: - Screen capture

func requireScreenCapture() throws {
	if !CGPreflightScreenCaptureAccess() {
		throw HelperError(code: "no_screen_capture", message: "Screen Recording permission is not granted")
	}
}

func rectArg(_ req: [String: Any]) throws -> CGRect {
	guard let x = req["x"] as? Double ?? (req["x"] as? Int).map(Double.init),
	      let y = req["y"] as? Double ?? (req["y"] as? Int).map(Double.init),
	      let w = req["w"] as? Double ?? (req["w"] as? Int).map(Double.init),
	      let h = req["h"] as? Double ?? (req["h"] as? Int).map(Double.init),
	      w > 0, h > 0 else {
		throw HelperError(code: "bad_request", message: "x, y, w, h required")
	}

	return CGRect(x: x, y: y, width: w, height: h)
}

/// The overlay helper's process, when it is showing: captures leave its window out, so OCR, pixel
/// reads and change detection see the screen as it would be without the overlay. Set per request.
var excludePid: pid_t?
var excludeCache: (pid: pid_t, filter: SCContentFilter, display: SCDisplay)?

/// A filter for the main display without the overlay's windows, or nil if the overlay has none on screen.
func overlayExcludingFilter(_ pid: pid_t) -> (SCContentFilter, SCDisplay)? {
	if let cached = excludeCache, cached.pid == pid { return (cached.filter, cached.display) }
	let done = DispatchSemaphore(value: 0)
	var content: SCShareableContent?
	SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { c, _ in
		content = c
		done.signal()
	}
	guard done.wait(timeout: .now() + 3) == .success, let content,
	      let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else { return nil }
	let apps = content.applications.filter { $0.processID == pid }
	guard !apps.isEmpty else { return nil }
	let filter = SCContentFilter(display: display, excludingApplications: apps, exceptingWindows: [])
	excludeCache = (pid, filter, display)
	return (filter, display)
}

func capture(_ rect: CGRect) throws -> CGImage {
	try requireScreenCapture()
	let done = DispatchSemaphore(value: 0)
	var image: CGImage?
	var failure: Error?
	let onMain = CGDisplayBounds(CGMainDisplayID()).contains(rect)
	if let pid = excludePid, onMain, let (filter, display) = overlayExcludingFilter(pid) {
		let config = SCStreamConfiguration()
		let scale = CGFloat(filter.pointPixelScale)
		config.sourceRect = rect.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
		config.width = max(1, Int((rect.width * scale).rounded()))
		config.height = max(1, Int((rect.height * scale).rounded()))
		config.showsCursor = false
		SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, err in
			image = img
			failure = err
			done.signal()
		}
	} else {
		SCScreenshotManager.captureImage(in: rect) { img, err in
			image = img
			failure = err
			done.signal()
		}
	}
	if done.wait(timeout: .now() + 5) == .timedOut {
		throw HelperError(code: "capture_failed", message: "Screen capture timed out (a system permission dialog may be waiting)")
	}

	guard let image else {
		// The overlay may have restarted with a new window: look it up again next time
		excludeCache = nil
		let message = failure.map { "\($0.localizedDescription)" } ?? "no image"
		let denied = (failure as NSError?)?.code == SCStreamError.userDeclined.rawValue
		throw HelperError(code: denied ? "no_screen_capture" : "capture_failed", message: "Screen capture failed: \(message)")
	}

	return image
}

/// Draw an image into a bitmap of the given size and colour space, returning its bytes.
func render(_ image: CGImage, width: Int, height: Int, gray: Bool) -> [UInt8] {
	let bpp = gray ? 1 : 4
	var bytes = [UInt8](repeating: 0, count: width * height * bpp)
	let space = gray ? CGColorSpace(name: CGColorSpace.linearGray)! : CGColorSpace(name: CGColorSpace.sRGB)!
	let info = gray ? CGImageAlphaInfo.none.rawValue : CGImageAlphaInfo.premultipliedLast.rawValue
	bytes.withUnsafeMutableBytes { buf in
		let ctx = CGContext(data: buf.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * bpp, space: space, bitmapInfo: info)!
		ctx.interpolationQuality = .medium
		ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
	}
	return bytes
}

func thumb(_ req: [String: Any]) throws -> [String: Any] {
	let rect = try rectArg(req)
	let maxw = req["maxw"] as? Int ?? 400
	let image = try capture(rect)
	let scale = min(1.0, Double(maxw) / Double(image.width))
	let w = max(1, Int(Double(image.width) * scale))
	let h = max(1, Int(Double(image.height) * scale))
	if req["rgb"] as? Bool ?? false {
		// Colour, for matching things that differ from their surroundings by hue more than brightness
		let rgba = render(image, width: w, height: h, gray: false)
		var rgb = [UInt8](repeating: 0, count: w * h * 3)
		for i in 0..<(w * h) {
			rgb[i * 3] = rgba[i * 4]
			rgb[i * 3 + 1] = rgba[i * 4 + 1]
			rgb[i * 3 + 2] = rgba[i * 4 + 2]
		}
		return ["w": w, "h": h, "rgb": Data(rgb).base64EncodedString()]
	}
	let bytes = render(image, width: w, height: h, gray: true)
	return ["w": w, "h": h, "gray": Data(bytes).base64EncodedString()]
}

func pixel(_ req: [String: Any]) throws -> [String: Any] {
	guard let x = req["x"] as? Double ?? (req["x"] as? Int).map(Double.init),
	      let y = req["y"] as? Double ?? (req["y"] as? Int).map(Double.init) else {
		throw HelperError(code: "bad_request", message: "x, y required")
	}

	let image = try capture(CGRect(x: floor(x), y: floor(y), width: 1, height: 1))
	let bytes = render(image, width: 1, height: 1, gray: false)
	return ["hex": String(format: "#%02x%02x%02x", bytes[0], bytes[1], bytes[2])]
}

// MARK: - Frame stream

/// A running capture of one screen region at the display's frame rate, scaled to a small size on
/// the GPU, for a loop that looks many times a second (a game's view). The latest frame waits in
/// memory; stream_frame writes it as RGB to a file for the caller to read (cheaper than base64).
final class FrameStream: NSObject, SCStreamOutput {
	let stream: SCStream
	let lock = NSCondition()
	var latest: (data: [UInt8], w: Int, h: Int, seq: Int, atMs: Double)?
	var seq = 0

	init(filter: SCContentFilter, config: SCStreamConfiguration) {
		stream = SCStream(filter: filter, configuration: config, delegate: nil)
		super.init()
	}

	func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
		guard type == .screen, buffer.isValid, let px = CMSampleBufferGetImageBuffer(buffer) else { return }
		// Only frames with new content (ScreenCaptureKit also sends idle and blank ones)
		if let info = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
		   let raw = info.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw), status != .complete {
			return
		}

		CVPixelBufferLockBaseAddress(px, .readOnly)
		defer { CVPixelBufferUnlockBaseAddress(px, .readOnly) }
		let w = CVPixelBufferGetWidth(px), h = CVPixelBufferGetHeight(px)
		let row = CVPixelBufferGetBytesPerRow(px)
		guard let base = CVPixelBufferGetBaseAddress(px)?.assumingMemoryBound(to: UInt8.self) else { return }
		var rgb = [UInt8](repeating: 0, count: w * h * 3)
		rgb.withUnsafeMutableBufferPointer { out in
			for y in 0..<h {
				let src = base + y * row
				var o = y * w * 3
				for x in 0..<w {
					// BGRA
					out[o] = src[x * 4 + 2]
					out[o + 1] = src[x * 4 + 1]
					out[o + 2] = src[x * 4]
					o += 3
				}
			}
		}
		lock.lock()
		seq += 1
		latest = (rgb, w, h, seq, Date().timeIntervalSince1970 * 1000)
		lock.broadcast()
		lock.unlock()
	}
}

var frameStream: FrameStream?
var frameStreamRect: CGRect?

func streamStart(_ req: [String: Any]) throws -> [String: Any] {
	try requireScreenCapture()
	let rect = try rectArg(req)
	let maxw = req["maxw"] as? Int ?? 960
	let fps = req["fps"] as? Int ?? 60
	if let s = frameStream, frameStreamRect == rect {
		return ["started": false, "running": true, "seq": s.seq]
	}

	_ = try? streamStop([:])
	let done = DispatchSemaphore(value: 0)
	var content: SCShareableContent?
	SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { c, _ in
		content = c
		done.signal()
	}
	guard done.wait(timeout: .now() + 3) == .success, let content,
	      let display = content.displays.first(where: { CGRect(x: $0.frame.minX, y: $0.frame.minY, width: $0.frame.width, height: $0.frame.height).contains(rect) }) else {
		throw HelperError(code: "capture_failed", message: "No display holds that region")
	}

	// Leave the overlay's windows out, as other captures do
	let apps = excludePid.map { pid in content.applications.filter { $0.processID == pid } } ?? []
	let filter = SCContentFilter(display: display, excludingApplications: apps, exceptingWindows: [])
	let config = SCStreamConfiguration()
	config.sourceRect = rect.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
	let scale = min(1.0, Double(maxw) / Double(rect.width))
	config.width = max(1, Int((rect.width * scale).rounded()))
	config.height = max(1, Int((rect.height * scale).rounded()))
	config.pixelFormat = kCVPixelFormatType_32BGRA
	config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
	config.queueDepth = 3
	config.showsCursor = false
	let s = FrameStream(filter: filter, config: config)
	try s.stream.addStreamOutput(s, type: .screen, sampleHandlerQueue: DispatchQueue(label: "frames"))
	var failure: Error?
	let started = DispatchSemaphore(value: 0)
	s.stream.startCapture { err in
		failure = err
		started.signal()
	}
	if started.wait(timeout: .now() + 5) == .timedOut || failure != nil {
		throw HelperError(code: "capture_failed", message: "Could not start the frame stream: \(failure.map { "\($0.localizedDescription)" } ?? "timed out")")
	}

	frameStream = s
	frameStreamRect = rect
	return ["started": true, "w": config.width, "h": config.height]
}

func streamStop(_ req: [String: Any]) throws -> [String: Any] {
	guard let s = frameStream else { return ["stopped": false] }
	frameStream = nil
	frameStreamRect = nil
	let done = DispatchSemaphore(value: 0)
	s.stream.stopCapture { _ in done.signal() }
	_ = done.wait(timeout: .now() + 2)
	return ["stopped": true]
}

/// The newest frame that arrived after `after_ms` (epoch ms; waiting up to wait_ms for one), as RGB
/// written to `path`. A loop passes the time of its last action, so it never sees the screen from before it.
func streamFrame(_ req: [String: Any]) throws -> [String: Any] {
	guard let s = frameStream else { throw HelperError(code: "no_stream", message: "No frame stream running (stream_start first)") }
	guard let path = req["path"] as? String else { throw HelperError(code: "bad_request", message: "path required") }
	let after = req["after_ms"] as? Double ?? (req["after_ms"] as? Int).map(Double.init) ?? 0
	let waitMs = req["wait_ms"] as? Double ?? (req["wait_ms"] as? Int).map(Double.init) ?? 500
	let deadline = Date().addingTimeInterval(waitMs / 1000)
	s.lock.lock()
	while (s.latest == nil || s.latest!.atMs <= after) && s.lock.wait(until: deadline) {}
	let f = s.latest
	s.lock.unlock()
	guard let f else { throw HelperError(code: "no_frame", message: "No frame yet") }
	try Data(f.data).write(to: URL(fileURLWithPath: path))
	return ["w": f.w, "h": f.h, "seq": f.seq, "at_ms": f.atMs, "fresh": f.atMs > after]
}

// MARK: - OCR

func ocr(_ req: [String: Any], query: String?) throws -> [String: Any] {
	let rect = try rectArg(req)
	let t0 = now()
	let image = try capture(rect)
	let t1 = now()
	let request = VNRecognizeTextRequest()
	request.recognitionLevel = (req["fast"] as? Bool ?? false) ? .fast : .accurate
	request.usesLanguageCorrection = true
	try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
	let t2 = now()

	// Vision boxes are normalized with a bottom-left origin; convert to global top-left points
	func toGlobal(_ box: CGRect) -> [String: Double] {
		[
			"x": Double(rect.minX + (box.minX * rect.width)),
			"y": Double(rect.minY + ((1 - box.maxY) * rect.height)),
			"w": Double(box.width * rect.width),
			"h": Double(box.height * rect.height),
		]
	}

	var lines: [[String: Any]] = []
	for observation in request.results ?? [] {
		guard let candidate = observation.topCandidates(1).first else { continue }
		var line: [String: Any] = ["text": candidate.string, "conf": Double(candidate.confidence)]
		for (k, v) in toGlobal(observation.boundingBox) { line[k] = v }
		if let query, !query.isEmpty,
		   let range = candidate.string.range(of: query, options: [.caseInsensitive, .diacriticInsensitive]),
		   let box = try? candidate.boundingBox(for: range) {
			for (k, v) in toGlobal(box.boundingBox) { line["m" + k] = v }
		}

		lines.append(line)
	}

	return ["lines": lines, "ms_capture": t1 - t0, "ms_ocr": t2 - t1]
}

// MARK: - Input

func input(_ req: [String: Any]) throws -> [String: Any] {
	guard let ops = req["ops"] as? [[Any]] else { throw HelperError(code: "bad_request", message: "ops required") }
	var sent = 0
	for op in ops {
		guard let kind = op.first as? String else { continue }
		let num = { (i: Int) -> Int in i < op.count ? ((op[i] as? NSNumber)?.intValue ?? 0) : 0 }
		switch kind {
		case "rel":
			let at = CGEvent(source: nil)?.location ?? .zero
			guard let e = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: at, mouseButton: .left) else { continue }
			e.setIntegerValueField(.mouseEventDeltaX, value: Int64(num(1)))
			e.setIntegerValueField(.mouseEventDeltaY, value: Int64(num(2)))
			e.post(tap: .cghidEventTap)
			sent += 1
		case "key":
			let down = op.count > 2 ? ((op[2] as? Bool) ?? ((op[2] as? NSNumber)?.boolValue ?? false)) : false
			guard let e = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(num(1)), keyDown: down) else { continue }
			e.post(tap: .cghidEventTap)
			sent += 1
		case "sleep":
			Thread.sleep(forTimeInterval: Double(num(1)) / 1000)
		default:
			throw HelperError(code: "bad_request", message: "Unknown input op \(kind)")
		}
	}
	return ["sent": sent]
}

// MARK: - Main loop

func handle(_ req: [String: Any]) throws -> [String: Any] {
	excludePid = (req["exclude"] as? Int).map { pid_t($0) }
	switch req["cmd"] as? String ?? "" {
	case "preflight":
		return ["accessibility": AXIsProcessTrusted(), "screen_capture": CGPreflightScreenCaptureAccess()]
	case "tree": return try tree(req)
	case "activate": return try activate(req)
	case "press": return try press(req)
	case "hittest": return try hittest(req)
	case "ocr": return try ocr(req, query: nil)
	case "ocrfind": return try ocr(req, query: req["text"] as? String)
	case "thumb": return try thumb(req)
	case "stream_start": return try streamStart(req)
	case "stream_frame": return try streamFrame(req)
	case "stream_stop": return try streamStop(req)
	case "pixel": return try pixel(req)
	case "input": return try input(req)
	case "menus": return try menus(req)
	case "sysprompt": return sysprompt()
	case "matchapp":
		// For the unit tests: which of `apps` ([[name, bundle, executable]]) `text` names
		let apps = (req["apps"] as? [[Any]] ?? []).map { a in (a.count > 0 ? a[0] as? String : nil, a.count > 1 ? a[1] as? String : nil, a.count > 2 ? a[2] as? String : nil) }
		return ["index": bestApp(req["text"] as? String ?? "", apps) ?? -1]
	default: throw HelperError(code: "bad_request", message: "Unknown command \(req["cmd"] ?? "nil")")
	}
}

let worker = Thread {
	while let line = readLine(strippingNewline: true) {
		guard let data = line.data(using: .utf8),
		      let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
			emit(["id": -1, "error": "Malformed request", "code": "bad_request"])
			continue
		}

		let id = req["id"] ?? -1
		do {
			emit(["id": id, "result": try handle(req)])
		} catch let error as HelperError {
			emit(["id": id, "error": error.message, "code": error.code])
		} catch {
			emit(["id": id, "error": "\(error)", "code": "failed"])
		}
	}
	exit(0)
}
worker.stackSize = 8 << 20
worker.start()
// The main run loop keeps NSWorkspace's app list current and services ScreenCaptureKit callbacks
RunLoop.main.run()
