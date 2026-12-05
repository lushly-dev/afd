export default {
	logLevel: 'warn',
	build: {
		outDir: 'out',
		emptyOutDir: true,
		minify: true,
		modulePreload: false,
		rollupOptions: {
			input: { frame: 'frame.ts', 'frame-core': 'frame-core.ts', shim: 'shim.ts', kit: 'kit.ts' },
			output: { format: 'es', entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' },
			preserveEntrySignatures: 'exports-only',
		},
	},
};
