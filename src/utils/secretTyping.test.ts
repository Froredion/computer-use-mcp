import {
	afterEach, describe, expect, it, vi,
} from 'vitest';

describe('typeSecret', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it('refuses off Windows, before asking the agent for anything', async () => {
		if (process.platform === 'win32') {
			return;
		}

		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);
		const {typeSecret} = await import('./secretTyping.js');
		await expect(typeSecret('roblox', 'password')).rejects.toThrow(/Windows VMs only/);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('only types Roblox logins into Roblox Studio signed by Roblox Corporation', async () => {
		const {SECRET_TARGETS} = await import('./secretTyping.js');
		expect(SECRET_TARGETS).toEqual({roblox: {programs: ['RobloxStudioBeta.exe'], signer: 'Roblox Corporation', app: 'Roblox Studio'}});
	});
});
