import { defineConfig } from 'tsup';

export default defineConfig({
	entry: [
		'src/index.ts',
		'src/handler.ts',
		'src/client.ts',
		'src/sw.ts',
		'src/contrail.ts',
		'src/sqlite.ts'
	],
	format: ['esm'],
	dts: true,
	sourcemap: true,
	clean: true,
	external: ['node:sqlite'],
	removeNodeProtocol: false
});
