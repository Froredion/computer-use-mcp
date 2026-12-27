/**
 * Argument shapes models reach for that mean something unambiguous, rewritten to ours before
 * validation, so a guess costs nothing instead of a round trip on an error. Taken from bench
 * transcripts (bench/real, GPT-6.1 Terra and Claude): key("cmd","n"), {press: "cmd+a"},
 * {modifiers: ["cmd"]}, wait(500) meant as milliseconds, app_script with its script in code, wait_for any of one text.
 */

const keyActions = new Set(['key', 'key_down', 'key_up', 'hold_key']);

/** Above this, a wait's duration can only be milliseconds (no step waits a minute or more). */
const millisecondsFrom = 60;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function lenientOne(step: Record<string, unknown>): Record<string, unknown> {
	const s = {...step};
	const action = typeof s.action === 'string' ? s.action : '';

	if (keyActions.has(action)) {
		if (s.text === undefined) {
			for (const k of ['press', 'key', 'keys', 'combo']) {
				if (s[k] !== undefined) {
					s.text = s[k];
					Reflect.deleteProperty(s, k);
					break;
				}
			}
		}

		if (Array.isArray(s.text) && s.text.every((x) => typeof x === 'string')) {
			s.text = s.text.join('+');
		}

		const mods = typeof s.modifiers === 'string' ? [s.modifiers] : s.modifiers;
		if (Array.isArray(mods) && mods.every((x) => typeof x === 'string') && typeof s.text === 'string') {
			s.text = [...mods, s.text].join('+');
			delete s.modifiers;
		}
	}

	if (action === 'wait') {
		if (s.duration === undefined) {
			if (typeof s.seconds === 'number') {
				s.duration = s.seconds;
				delete s.seconds;
			} else if (typeof s.ms === 'number') {
				s.duration = s.ms / 1000;
				delete s.ms;
			}
		}

		if (typeof s.duration === 'number' && s.duration > millisecondsFrom) {
			s.duration /= 1000;
		}
	}

	if (action === 'app_script' && s.text === undefined) {
		for (const k of ['code', 'script', 'source']) {
			if (typeof s[k] === 'string') {
				s.text = s[k];
				Reflect.deleteProperty(s, k);
				break;
			}
		}
	}

	// wait_for any: ["A"] is wait_for "A"
	if (action === 'wait_for' && s.text === undefined && Array.isArray(s.any) && s.any.length === 1 && typeof s.any[0] === 'string') {
		s.text = s.any[0];
		delete s.any;
	}

	// Nested steps: if/repeat/try blocks and sequence tracks
	for (const [k, v] of Object.entries(s)) {
		if (Array.isArray(v)) {
			s[k] = lenient(v);
		}
	}

	return s;
}

/** Rewrite a step, a list of steps (nested lists too) or a sequence; anything else is returned as is. */
export function lenient<T>(input: T): T {
	if (Array.isArray(input)) {
		return input.map((x) => (Array.isArray(x) || isRecord(x) ? lenient(x) : x)) as T;
	}

	if (isRecord(input)) {
		if (typeof input.action === 'string') {
			return lenientOne(input) as T;
		}

		// A sequence: {tracks: [[step, ...], ...]}
		if (Array.isArray(input.tracks)) {
			return {...input, tracks: lenient(input.tracks)} as T;
		}
	}

	return input;
}
