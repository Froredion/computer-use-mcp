// Library exports for programmatic usage
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {registerAll} from './tools/index.js';
import {buildInstructions, MemoryStore, memoryDir} from './utils/memory.js';
import {loadFleet} from './utils/fleet.js';

export function createServer(): McpServer {
	const memory = new MemoryStore(memoryDir(), loadFleet());
	const server = new McpServer(
		{
			name: 'computer-use-mcp',
			version: '1.0.0',
		},
		{
			// Read once per session, so what was learned in earlier sessions is in the model's system prompt
			instructions: buildInstructions(memory),
		},
	);

	registerAll(server, memory);

	return server;
}
