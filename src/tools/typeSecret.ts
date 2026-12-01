import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {jsonResult} from '../utils/response.js';
import {typeSecret} from '../utils/secretTyping.js';

export function registerTypeSecret(server: McpServer): void {
	server.registerTool(
		'type_secret',
		{
			title: 'Type a staged login',
			description: [
				'Types a login the Superbullet VMs panel keeps into an app\'s sign-in window, without showing it to you.',
				'Someone presses "Sign the VM in" on the login in the panel first; it is then ready on this VM for 15 minutes.',
				'Click the field (username or password) in the app\'s own sign-in window, then call this with that field.',
				'It refuses unless the foreground window is the app\'s (Roblox Studio for service "roblox", signed by Roblox Corporation),',
				'and stops if focus leaves that window. It answers only whether it typed. Windows only.',
				'Never ask for, reveal or type these values any other way.',
			].join(' '),
			inputSchema: z.object({
				service: z.enum(['roblox']).describe('Whose login to type: "roblox" types into Roblox Studio'),
				field: z.enum(['username', 'password']).describe('Which part of the login to type into the focused field'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async ({service, field}) => {
			const result = await typeSecret(service, field);
			return {...jsonResult(result), isError: !result.typed};
		},
	);
}
