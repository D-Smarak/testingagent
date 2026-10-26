import {build} from 'esbuild';
await build({entryPoints:{coordinator:'apps/coordinator/src/index.ts',worker:'packages/worker/src/index.ts',cli:'packages/cli/src/index.ts'},outdir:'dist',bundle:true,platform:'node',format:'esm',packages:'external',sourcemap:true});
