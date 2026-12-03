import {configDefaults, defineConfig} from 'vitest/config';

export default defineConfig({
	test: {
		// .bench-baseline is an old copy of this repo, built by npm run bench:setup for the benchmark
		exclude: [...configDefaults.exclude, '.bench-baseline/**'],
	},
});
