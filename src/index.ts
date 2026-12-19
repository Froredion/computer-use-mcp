// Library exports for programmatic usage
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {registerAll} from './tools/index.js';
import {plainMode} from './tools/computer.js';
import {buildInstructions, MemoryStore, memoryDir} from './utils/memory.js';
import {loadFleet} from './utils/fleet.js';
import {Learner} from './utils/learning.js';

/** `learnerFor` is for tests and evals that need to see or drive what the server learns. */
export function createServer(learnerFor: (memory: MemoryStore) => Learner = (memory) => new Learner(memory)): McpServer {
	const memory = new MemoryStore(memoryDir(), loadFleet());
	const learner = learnerFor(memory);
	const server = new McpServer(
		{
			name: 'computer-use-mcp',
			version: '1.0.0',
		},
		// Read once per session, so what was learned in earlier sessions is in the model's system prompt
		plainMode() ? {} : {instructions: buildInstructions(memory)},
	);

	registerAll(server, memory, learner);

	return server;
}
