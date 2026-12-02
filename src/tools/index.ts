import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {Learner} from '../utils/learning.js';
import {MemoryStore} from '../utils/memory.js';
import {registerComputer} from './computer.js';
import {registerTypeSecret} from './typeSecret.js';
import {registerMemory} from './memory.js';

export function registerAll(server: McpServer, memory = new MemoryStore(), learner = new Learner(memory)): void {
	registerComputer(server, memory, learner);
	registerTypeSecret(server);
	registerMemory(server, memory, learner);
}
