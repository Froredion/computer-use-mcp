import domdomegg from 'eslint-config-domdomegg';

/** @type {import('@typescript-eslint/utils').TSESLint.FlatConfig.ConfigFile} */
export default [
	// The benchmark's baseline: an old copy of this repo, built by npm run bench:setup
	{ignores: ['.bench-baseline/**']},
	...domdomegg,
];
