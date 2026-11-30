import {Key} from '@nut-tree-fork/nut-js';

/**
 * Windows keys for the native input player (helper/input-helper-win.cs): [virtual-key code, scan
 * code (set 1), extended (E0-prefixed)]. Keys are sent by scan code, which is what games reading raw
 * input or DirectInput see, so these are positions on a US keyboard, not characters. A scan code of 0
 * means the key has none (media keys, Pause) and goes by virtual-key code instead.
 */
export type WinKey = [vk: number, scan: number, extended: boolean];

const letters = 'QWERTYUIOP ASDFGHJKL ZXCVBNM';
const winKeyCodes: Partial<Record<Key, WinKey>> = {
	[Key.Escape]: [0x1B, 0x01, false],
	[Key.Num1]: [0x31, 0x02, false],
	[Key.Num2]: [0x32, 0x03, false],
	[Key.Num3]: [0x33, 0x04, false],
	[Key.Num4]: [0x34, 0x05, false],
	[Key.Num5]: [0x35, 0x06, false],
	[Key.Num6]: [0x36, 0x07, false],
	[Key.Num7]: [0x37, 0x08, false],
	[Key.Num8]: [0x38, 0x09, false],
	[Key.Num9]: [0x39, 0x0A, false],
	[Key.Num0]: [0x30, 0x0B, false],
	[Key.Minus]: [0xBD, 0x0C, false],
	[Key.Equal]: [0xBB, 0x0D, false],
	[Key.Backspace]: [0x08, 0x0E, false],
	[Key.Tab]: [0x09, 0x0F, false],
	[Key.LeftBracket]: [0xDB, 0x1A, false],
	[Key.RightBracket]: [0xDD, 0x1B, false],
	[Key.Return]: [0x0D, 0x1C, false],
	[Key.LeftControl]: [0xA2, 0x1D, false],
	[Key.Semicolon]: [0xBA, 0x27, false],
	[Key.Quote]: [0xDE, 0x28, false],
	[Key.Grave]: [0xC0, 0x29, false],
	[Key.LeftShift]: [0xA0, 0x2A, false],
	[Key.Backslash]: [0xDC, 0x2B, false],
	[Key.Comma]: [0xBC, 0x33, false],
	[Key.Period]: [0xBE, 0x34, false],
	[Key.Slash]: [0xBF, 0x35, false],
	[Key.RightShift]: [0xA1, 0x36, false],
	[Key.Multiply]: [0x6A, 0x37, false],
	[Key.LeftAlt]: [0xA4, 0x38, false],
	[Key.Space]: [0x20, 0x39, false],
	[Key.CapsLock]: [0x14, 0x3A, false],
	[Key.NumLock]: [0x90, 0x45, false],
	[Key.ScrollLock]: [0x91, 0x46, false],
	[Key.NumPad7]: [0x67, 0x47, false],
	[Key.NumPad8]: [0x68, 0x48, false],
	[Key.NumPad9]: [0x69, 0x49, false],
	[Key.Subtract]: [0x6D, 0x4A, false],
	[Key.NumPad4]: [0x64, 0x4B, false],
	[Key.NumPad5]: [0x65, 0x4C, false],
	[Key.NumPad6]: [0x66, 0x4D, false],
	[Key.Add]: [0x6B, 0x4E, false],
	[Key.NumPad1]: [0x61, 0x4F, false],
	[Key.NumPad2]: [0x62, 0x50, false],
	[Key.NumPad3]: [0x63, 0x51, false],
	[Key.NumPad0]: [0x60, 0x52, false],
	[Key.Decimal]: [0x6E, 0x53, false],
	[Key.Clear]: [0x0C, 0x4C, false],
	[Key.F11]: [0x7A, 0x57, false],
	[Key.F12]: [0x7B, 0x58, false],
	[Key.Enter]: [0x0D, 0x1C, true],
	[Key.RightControl]: [0xA3, 0x1D, true],
	[Key.Divide]: [0x6F, 0x35, true],
	[Key.Print]: [0x2C, 0x37, true],
	[Key.RightAlt]: [0xA5, 0x38, true],
	[Key.Home]: [0x24, 0x47, true],
	[Key.Up]: [0x26, 0x48, true],
	[Key.PageUp]: [0x21, 0x49, true],
	[Key.Left]: [0x25, 0x4B, true],
	[Key.Right]: [0x27, 0x4D, true],
	[Key.End]: [0x23, 0x4F, true],
	[Key.Down]: [0x28, 0x50, true],
	[Key.PageDown]: [0x22, 0x51, true],
	[Key.Insert]: [0x2D, 0x52, true],
	[Key.Delete]: [0x2E, 0x53, true],
	[Key.LeftSuper]: [0x5B, 0x5B, true],
	[Key.LeftWin]: [0x5B, 0x5B, true],
	[Key.LeftCmd]: [0x5B, 0x5B, true],
	[Key.LeftMeta]: [0x5B, 0x5B, true],
	[Key.RightSuper]: [0x5C, 0x5C, true],
	[Key.RightWin]: [0x5C, 0x5C, true],
	[Key.RightCmd]: [0x5C, 0x5C, true],
	[Key.RightMeta]: [0x5C, 0x5C, true],
	[Key.Menu]: [0x5D, 0x5D, true],
	// No scan code: sent by virtual-key code
	[Key.Pause]: [0x13, 0, false],
	[Key.AudioMute]: [0xAD, 0, false],
	[Key.AudioVolDown]: [0xAE, 0, false],
	[Key.AudioVolUp]: [0xAF, 0, false],
	[Key.AudioNext]: [0xB0, 0, false],
	[Key.AudioPrev]: [0xB1, 0, false],
	[Key.AudioStop]: [0xB2, 0, false],
	[Key.AudioPlay]: [0xB3, 0, false],
	[Key.AudioPause]: [0xB3, 0, false],
};

// Letters: Q-P are 0x10-0x19, A-L 0x1E-0x26, Z-M 0x2C-0x32
for (const [row, first] of letters.split(' ').map((r, i): [string, number] => [r, [0x10, 0x1E, 0x2C][i]!])) {
	[...row].forEach((ch, i) => {
		winKeyCodes[Key[ch as keyof typeof Key]] = [ch.charCodeAt(0), first + i, false];
	});
}

// F1-F10 are 0x3B-0x44; F13-F23 0x64-0x6E; F24 0x76
for (let n = 1; n <= 24; n++) {
	if (n === 11 || n === 12) {
		continue;
	}

	const scan = n <= 10 ? 0x3A + n : (n <= 23 ? 0x64 + (n - 13) : 0x76);
	winKeyCodes[Key[`F${n}` as keyof typeof Key]] = [0x6F + n, scan, false];
}

export function winKeyCode(key: Key): WinKey | undefined {
	return winKeyCodes[key];
}
