import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {registerComputer} from './computer.js';
import {registerTypeSecret} from './typeSecret.js';

export function registerAll(server: McpServer): void {
	registerComputer(server);
	registerTypeSecret(server);
}
