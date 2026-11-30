import {describe, it, expect} from 'vitest';
import {explain, HelperError, permissionAppName} from './perceptionHelper.js';

describe('explain', () => {
	it('names the app to allow when a permission is missing', () => {
		const app = permissionAppName();
		expect(explain(new HelperError('no', 'no_accessibility')).message)
			.toBe(`Accessibility permission is missing. Allow "${app}" in System Settings > Privacy & Security > Accessibility, then restart it.`);
		expect(explain(new HelperError('no', 'no_screen_capture')).message)
			.toMatch(new RegExp(`Screen Recording permission is missing .*Allow "${app}" in System Settings > Privacy & Security > Screen & System Audio Recording`));
	});

	it('passes other errors through', () => {
		expect(explain(new HelperError('Google Chrome has no open window', 'no_window')).message).toBe('Google Chrome has no open window');
	});
});
