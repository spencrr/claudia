#!/usr/bin/env node
import { loadConfig } from './config.ts';
import { claudeEnv, codexArgs, codexEnv, defaultCodexModel, ensureProxy, fetchCatalog, hasFlag, isClientMetaCommand, peekModel, runClient, writeClaudeSettings } from './launch.ts';
import { VERSION } from './proxy.ts';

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
			if (isClientMetaCommand(command, args)) {
				process.exitCode = await runClient(command, args, process.env);
				break;
			}
			const proxy = await ensureProxy(loadConfig());
			let cleanup = async () => { };
			try {
				const catalog = await fetchCatalog(proxy);
				const model = peekModel(args);
				let env: NodeJS.ProcessEnv;
				let clientArgs: readonly string[];
				if (command === 'claude') {
					env = claudeEnv(process.env, proxy, catalog, model);
					// Claude Code only honors the last --settings flag; skip injection if the caller supplied one.
					if (hasFlag(args, '--settings')) {
						clientArgs = args;
					} else {
						const settings = await writeClaudeSettings(proxy, catalog);
						cleanup = settings.cleanup;
						clientArgs = ['--settings', settings.file, ...args];
					}
				} else {
					env = codexEnv(process.env, proxy, catalog, model);
					clientArgs = codexArgs(proxy, args, model ? undefined : defaultCodexModel(catalog)?.id);
				}
				process.on('SIGINT', () => { }); // let the child handle Ctrl+C
				process.exitCode = await runClient(command, clientArgs, env);
			} finally {
				await cleanup();
				proxy.close();
			}
			break;
		}
		case '-V':
		case '--version':
			console.log(`claudia ${VERSION}`);
			break;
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
