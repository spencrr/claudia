#!/usr/bin/env node
import { loadConfig } from './config.ts';
import { claudeEnv, codexArgs, codexEnv, defaultCodexModel, ensureProxy, fetchCatalog, peekModel, runClient } from './launch.ts';

const USAGE = 'usage: claudia [serve | claude [args...] | codex [args...] | models]';
const [command = 'serve', ...args] = process.argv.slice(2);

try {
	switch (command) {
		case 'serve':
			await import('./main.ts');
			break;
		case 'models': {
			const proxy = await ensureProxy(loadConfig());
			try {
				for (const model of await fetchCatalog(proxy)) {
					console.log(model.id);
				}
			} finally {
				proxy.close();
			}
			break;
		}
		case 'claude':
		case 'codex': {
			const proxy = await ensureProxy(loadConfig());
			try {
				const catalog = await fetchCatalog(proxy);
				const model = peekModel(args);
				const [env, clientArgs] = command === 'claude'
					? [claudeEnv(process.env, proxy, catalog, model), args]
					: [codexEnv(process.env, proxy, catalog, model), codexArgs(proxy, args, model ? undefined : defaultCodexModel(catalog)?.id)];
				process.on('SIGINT', () => { }); // let the child handle Ctrl+C
				process.exitCode = await runClient(command, clientArgs, env);
			} finally {
				proxy.close();
			}
			break;
		}
		case '-h':
		case '--help':
			console.log(USAGE);
			break;
		default:
			console.error(USAGE);
			process.exitCode = 2;
	}
} catch (err) {
	console.error(`claudia: ${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 1;
}
