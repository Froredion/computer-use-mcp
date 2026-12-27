#!/usr/bin/env node
import {execSync} from 'node:child_process';
import {createHash, timingSafeEqual} from 'node:crypto';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

// Clear macOS quarantine attributes from native binaries before importing them
// This is needed for MCPB packages downloaded from the internet
if (process.platform === 'darwin') {
	try {
		const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
		execSync(`xattr -cr "${projectRoot}/node_modules"`, {stdio: 'ignore'});
	} catch {
		// Ignore errors - xattr may not exist or may fail on some files
	}
}

import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import {createServer} from './index.js';
import {bundleFromDir, loadFleet, refreshFleet} from './utils/fleet.js';
import {MemoryStore, memoryDir, workflowLine} from './utils/memory.js';
import {parseRunArgs, type RunArgs} from './utils/cli.js';

/**
 * Start the perception helper and take one throwaway capture in the background, while the client's
 * first model request is in flight, so the first find or screenshot doesn't pay their start-up
 * (about 0.7 s). Nothing is sent anywhere. COMPUTER_USE_MCP_WARM=0 turns it off.
 */
function warmUp(): void {
	if (process.env.COMPUTER_USE_MCP_WARM === '0') {
		return;
	}

	void (async () => {
		try {
			const {assertPerceptionSupported, helperCall} = await import('./utils/perceptionHelper.js');
			assertPerceptionSupported();
			await helperCall('thumb', {
				x: 0, y: 0, w: 64, h: 64, maxw: 16,
			});
			// Loads the text-recognition model, which the first find or wait_for otherwise waits for
			await helperCall('ocrfind', {
				x: 0, y: 0, w: 200, h: 40, text: 'warm',
			}, 60_000);
		} catch {
			// Not supported here, or no permission yet: the first real call reports it
		}

		try {
			const {grabScreen, encodeScreenshot, defaultScreenshotQuality} = await import('./utils/screenshot.js');
			const image = await grabScreen();
			await encodeScreenshot(image, 64, 36, undefined, defaultScreenshotQuality);
		} catch {
			// As above
		}
	})();
}

function setupSignalHandlers(cleanup: () => Promise<void>): void {
	process.on('SIGINT', async () => {
		await cleanup();
		process.exit(0);
	});
	process.on('SIGTERM', async () => {
		await cleanup();
		process.exit(0);
	});
}

(async () => {
	// `computer-use-mcp memory-bundle DIR [VERSION]`: print a fleet memory bundle to serve over HTTP
	if (process.argv[2] === 'memory-bundle') {
		const dir = process.argv[3];
		if (!dir) {
			console.error('usage: computer-use-mcp memory-bundle DIR [VERSION]');
			process.exit(2);
		}

		process.stdout.write(`${JSON.stringify(bundleFromDir(dir, process.argv[4]), null, '\t')}\n`);
		return;
	}

	// `computer-use-mcp retrain ROOT`: label the frames walks kept and train the game's detector again
	// (started by the server on its own, detached, so it outlives the session)
	if (process.argv[2] === 'retrain') {
		const python = process.env.COMPUTER_USE_MCP_TRAINER_PYTHON;
		if (!process.argv[3] || !python) {
			console.error('usage: COMPUTER_USE_MCP_TRAINER_PYTHON=... computer-use-mcp retrain ROOT');
			process.exit(2);
		}

		const {retrain} = await import('./utils/selfTrain.js');
		const job = await retrain(process.argv[3], {python, ...(process.env.COMPUTER_USE_MCP_CLAUDE ? {claude: process.env.COMPUTER_USE_MCP_CLAUDE} : {})});
		console.error(job ? `${job.phase}: ${job.dir}${job.error ? ` (${job.error})` : ''}` : 'nothing to retrain');
		process.exit(job?.phase === 'failed' ? 1 : 0);
	}

	// `computer-use-mcp list` / `computer-use-mcp run NAME [param=value ...] [--show]`: replay saved
	// workflows with no model involved, e.g. from a scheduler or a VM panel, in milliseconds instead
	// of a model session's seconds per step
	if (process.argv[2] === 'list' || process.argv[2] === 'run') {
		const status = await refreshFleet();
		if (status) {
			console.error(`computer-use-mcp: ${status}`);
		}

		const memory = new MemoryStore(memoryDir(), loadFleet());
		if (process.argv[2] === 'list') {
			const lines = [...memory.listWorkflows(), ...memory.listRecent()].map((w) => `${workflowLine(w)}${w.source === 'local' ? '' : ` (${w.source})`}`);
			process.stdout.write(lines.length > 0 ? `${lines.join('\n')}\n` : `Nothing saved yet in ${memory.dir}\n`);
			process.exit(0);
		}

		let args: RunArgs;
		try {
			args = parseRunArgs(process.argv.slice(3));
		} catch (error) {
			console.error((error as Error).message);
			process.exit(2);
		}

		try {
			const {runWorkflow} = await import('./tools/computer.js');
			const result = await runWorkflow(memory, args.name, args.params, {show: args.show, pace_ms: args.paceMs});
			// A screenshot is for a model; on a terminal it's just noise
			delete result.fail_screenshot;
			process.stdout.write(`${JSON.stringify(result)}\n`);
			process.exit(result.ok ? 0 : 1);
		} catch (error) {
			console.error(`computer-use-mcp run: ${error instanceof Error ? error.message : String(error)}`);
			process.exit(2);
		}
	}

	// A fleet memory served over HTTP is fetched once here and cached; sessions read the cache
	const fleetStatus = await refreshFleet();
	if (fleetStatus) {
		console.error(`computer-use-mcp: ${fleetStatus}`);
	}

	const transport = process.env.MCP_TRANSPORT || 'stdio';

	if (transport === 'stdio') {
		const server = createServer();
		setupSignalHandlers(async () => server.close());

		const stdioTransport = new StdioServerTransport();
		await server.connect(stdioTransport);
		warmUp();
		console.error('Computer Use MCP server running on stdio');
	} else if (transport === 'http') {
		const app = express();
		// With MCP_HTTP_TOKEN set, every request must carry it as a bearer token. Needed whenever the
		// server can do more than its callers (e.g. run elevated on Windows, scripts/windows-elevated.ps1)
		const token = process.env.MCP_HTTP_TOKEN;
		if (token) {
			const want = createHash('sha256').update(token).digest();
			app.use((req, res, next) => {
				const got = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1] ?? '';
				if (!timingSafeEqual(createHash('sha256').update(got).digest(), want)) {
					res.status(401).json({error: 'unauthorized'});
					return;
				}

				next();
			});
		}

		app.use(express.json());

		// Stateless: fresh server + transport per request — sharing either misroutes responses on concurrent requests with colliding JSON-RPC IDs (GHSA-345p-7cg4-v4c7).
		app.post('/mcp', async (req, res) => {
			const server = createServer();
			const httpTransport = new StreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});
			res.on('close', () => {
				void server.close();
			});
			await server.connect(httpTransport);
			await httpTransport.handleRequest(req, res, req.body);
		});

		const port = parseInt(process.env.PORT || '3000', 10);
		// Loopback only unless HOST says otherwise: this server controls the screen and keyboard
		const host = process.env.HOST || '127.0.0.1';
		const httpServer = app.listen(port, host, () => {
			console.error(`Computer Use MCP server running on http://${host}:${port}/mcp`);
			if (!token) {
				console.error('WARNING: no MCP_HTTP_TOKEN set, so the HTTP transport has no authentication. Only use behind a reverse proxy or in a secured setup.');
			}
		});

		setupSignalHandlers(async () => {
			httpServer.close();
		});
	} else {
		console.error(`Unknown transport: ${transport}. Use MCP_TRANSPORT=stdio or MCP_TRANSPORT=http`);
		process.exit(1);
	}
})();
