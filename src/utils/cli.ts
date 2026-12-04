/** Arguments of `computer-use-mcp run NAME [param=value ...] [--show] [--pace-ms N]`. */
export type RunArgs = {name: string; params: Record<string, string>; show: boolean; paceMs?: number | undefined};

export const runUsage = 'usage: computer-use-mcp run NAME [param=value ...] [--show] [--pace-ms N]';

/** Parse `run`'s arguments (after "run"). Throws with a usage message on anything it doesn't understand. */
export function parseRunArgs(argv: string[]): RunArgs {
	const [name, ...rest] = argv;
	if (!name || name.startsWith('-')) {
		throw new Error(runUsage);
	}

	const params: Record<string, string> = {};
	let show = false;
	let paceMs: number | undefined;
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i]!;
		if (word === '--show') {
			show = true;
		} else if (word === '--pace-ms') {
			i += 1;
			paceMs = Number(rest[i]);
			if (!Number.isFinite(paceMs) || paceMs < 0) {
				throw new Error(`--pace-ms needs a number of milliseconds\n${runUsage}`);
			}
		} else if (/^[A-Za-z_]\w*=/.test(word)) {
			const eq = word.indexOf('=');
			params[word.slice(0, eq)] = word.slice(eq + 1);
		} else {
			throw new Error(`Not a param=value: ${word}\n${runUsage}`);
		}
	}

	return {
		name, params, show, ...(paceMs === undefined ? {} : {paceMs}),
	};
}
