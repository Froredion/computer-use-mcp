"""Candidate elements from a computer-use-mcp accessibility tree (macOS AX or Windows UIA).

The same shape as GUI-JEPA's candidates, so its scorer can read them: interactive elements,
de-duplicated by box and capped at the 80 smallest, each with a normalised box, four flags
(clickable, long-clickable, editable, scrollable) and a text built from its own label, up to four
labels inside it, its role, a coarse screen region and an "editable" tag.
"""

MAX_CANDIDATES = 80

CLICKABLE = {
    # macOS Accessibility
    "AXButton", "AXLink", "AXMenuItem", "AXMenuBarItem", "AXCheckBox", "AXRadioButton", "AXPopUpButton",
    "AXMenuButton", "AXTab", "AXTabButton", "AXDisclosureTriangle", "AXCell", "AXRow", "AXImage",
    "AXStaticText", "AXSlider", "AXIncrementor", "AXSegmentedControl",
    # Windows UI Automation
    "Button", "Hyperlink", "MenuItem", "CheckBox", "RadioButton", "TabItem", "ListItem", "TreeItem",
    "ComboBox", "SplitButton", "DataItem", "Image", "Text", "Slider", "Spinner",
}
EDITABLE = {"AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXSecureTextField", "Edit", "Document"}
SCROLLABLE = {"AXScrollArea", "AXScrollBar", "ScrollBar"}


def _label(node):
    text = (node.get("title") or node.get("desc") or node.get("ph") or "").strip()
    if not text and node.get("role") not in ("AXRadioButton", "AXCheckBox", "CheckBox", "RadioButton"):
        # A toggle's value is its state ("0"/"1"), not a label
        text = (node.get("value") or "").strip()
    if not text and node.get("sub"):
        # Unlabelled standard controls: AXCloseButton -> "close button"
        sub = node["sub"].removeprefix("AX")
        text = "".join(f" {c.lower()}" if c.isupper() else c for c in sub).strip()
    return text


def region(cx, cy, w, h):
    v = "top" if cy < h / 3 else ("mid" if cy < 2 * h / 3 else "bottom")
    hz = "left" if cx < w / 3 else ("center" if cx < 2 * w / 3 else "right")
    return f"{v}-{hz}"


def candidates(tree, logical):
    """tree: the trace's tree ({nodes: [...]}, boxes in logical pixels); logical: {width, height}.

    Returns a list of {bounds: [x0, y0, x1, y1] normalised, box: logical [x0, y0, x1, y1],
    flags: [clickable, long_clickable, editable, scrollable], text, role, focused, node}.
    """
    width, height = logical["width"], logical["height"]
    if not tree or not isinstance(tree.get("nodes"), list):
        return []
    nodes = [n for n in tree["nodes"] if n.get("w") and n.get("h") and n.get("en", True)]
    labelled = [(n, _label(n)) for n in nodes]
    seen = {}
    for node, own in labelled:
        role = node.get("role", "")
        editable, clickable, scrollable = role in EDITABLE, role in CLICKABLE, role in SCROLLABLE
        if not (editable or clickable or scrollable):
            continue
        x0, y0 = max(0.0, node["x"]), max(0.0, node["y"])
        x1, y1 = min(width, node["x"] + node["w"]), min(height, node["y"] + node["h"])
        if x1 <= x0 or y1 <= y0:
            continue
        key = (round(x0), round(y0), round(x1), round(y1))
        if key in seen:
            # Same box: keep the editable or labelled one
            if (editable and not seen[key]["flags"][2]) or (own and not seen[key]["own"]):
                del seen[key]
            else:
                continue
        inside = [t for m, t in labelled
                  if t and m is not node and t.lower() != own.lower()
                  and m["x"] >= x0 - 2 and m["y"] >= y0 - 2 and m["x"] + m["w"] <= x1 + 2 and m["y"] + m["h"] <= y1 + 2][:4]
        parts = ([own[:40]] if own else []) + [t[:40] for t in inside]
        parts += [role.removeprefix("AX"), region((x0 + x1) / 2, (y0 + y1) / 2, width, height)]
        if editable:
            parts.append("editable")
        if not own and not inside:
            parts.insert(0, "icon")
        seen[key] = {
            "bounds": [x0 / width, y0 / height, x1 / width, y1 / height],
            "box": [x0, y0, x1, y1],
            "flags": [float(clickable), 0.0, float(editable), float(scrollable)],
            "text": " | ".join(p for p in parts if p),
            "role": role,
            "own": own,
            "focused": bool(node.get("foc")),
            "node": node.get("i"),
            "area": (x1 - x0) * (y1 - y0),
        }
    return sorted(seen.values(), key=lambda c: c["area"])[:MAX_CANDIDATES]


def locate(cands, x, y):
    """Index of the smallest candidate containing the logical point (x, y), or -1."""
    best, best_area = -1, None
    for i, c in enumerate(cands):
        x0, y0, x1, y1 = c["box"]
        if x0 <= x <= x1 and y0 <= y <= y1 and (best_area is None or c["area"] < best_area):
            best, best_area = i, c["area"]
    return best


def focused(cands):
    """Index of the focused editable candidate, or -1."""
    for i, c in enumerate(cands):
        if c["focused"] and c["flags"][2]:
            return i
    return -1
