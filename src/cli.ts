#!/usr/bin/env node
import { loadConfig } from './config.ts';
import { claudeEnv, codexArgs, codexEnv, defaultCodexModel, ensureProxy, fetchCatalog, hasFlag, isClientMetaCommand, peekCodexConfig, peekModel, runClient, writeClaudeSettings } from './launch.ts';
import { VERSION } from './proxy.ts';

const USAGE = 'usage: claudia [serve | claude [args...] | codex [args...] | models [--codex]]';
const MODELS_USAGE = 'usage: claudia models [--codex]';
const [command = 'serve', ...args] = process.argv.slice(2);

try {
	switch (command) {
		case 'serve':
			await import('./main.ts');
			break;
		case 'models': {
			if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
				console.log(MODELS_USAGE);
				break;
			}
			const codexOnly = args.length === 1 && args[0] === '--codex';
			if (args.length > 0 && !codexOnly) {
				console.error(MODELS_USAGE);
				process.exitCode = 2;
				break;
			}
			const proxy = await ensureProxy(loadConfig());
			try {
				const models = await fetchCatalog(proxy);
				for (const model of codexOnly ? models.filter(m => m.supported_endpoints.includes('/responses')) : models) {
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
					const codexModel = model ?? peekCodexConfig(args, 'model');
					env = codexEnv(process.env, proxy, catalog, codexModel);
					clientArgs = codexArgs(proxy, args, codexModel ? undefined : defaultCodexModel(catalog)?.id);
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
