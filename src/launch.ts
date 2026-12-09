import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalizeModelId } from './catalog.ts';
import type { Config } from './config.ts';
import { createUpstreamResolver } from './github.ts';
import { createLogger } from './log.ts';
import type { OpenAIModel } from './routes.ts';
import { createServer } from './server.ts';

export interface Proxy {
	readonly url: string;
	readonly apiKey: string | undefined;
	close(): void;
}

// Reuse a running claudia on the configured port, or bind a private one to an ephemeral loopback port.
export async function ensureProxy(config: Config, fetchFn = globalThis.fetch): Promise<Proxy> {
	const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
	const configured = `http://${host}:${config.port}`;
	const running = await fetchFn(`${configured}/health`).then(response => response.ok && response.headers.get('server') === 'claudia', () => false);
	if (running) {
		return { url: configured, apiKey: config.apiKey, close() { } };
	}
	const log = createLogger('error');
	const upstream = createUpstreamResolver(config, log);
	await upstream.get();
	const server = createServer({ config, upstream, log });
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		apiKey: config.apiKey,
		close: () => { server.closeAllConnections(); server.close(); },
	};
}

export async function fetchCatalog(proxy: Proxy, fetchFn = globalThis.fetch): Promise<OpenAIModel[]> {
	const response = await fetchFn(`${proxy.url}/v1/models`, { headers: proxy.apiKey ? { authorization: `Bearer ${proxy.apiKey}` } : {} });
	if (!response.ok) {
		throw new Error(`${proxy.url}/v1/models returned HTTP ${response.status}${response.status === 401 ? ' (set CLAUDIA_API_KEY)' : ''}`);
	}
	return ((await response.json()) as { data: OpenAIModel[] }).data;
}

export function peekModel(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === '--') {
			return undefined;
		}
		if (arg === '--model' || arg === '-m') {
			return args[i + 1];
		}
		if (arg.startsWith('--model=')) {
			return arg.slice('--model='.length);
		}
		if (arg.startsWith('-m') && arg.length > 2) {
			const rest = arg.slice(2);
			return rest.startsWith('=') ? rest.slice(1) : rest;
		}
	}
	return undefined;
}

export function peekCodexConfig(args: readonly string[], key: string): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === '--') {
			return undefined;
		}
		let entry: string | undefined;
		if (arg === '-c' || arg === '--config') {
			entry = args[++i];
		} else if (arg.startsWith('--config=')) {
			entry = arg.slice('--config='.length);
		} else if (arg.startsWith('-c') && arg.length > 2) {
			const rest = arg.slice(2);
			entry = rest.startsWith('=') ? rest.slice(1) : rest;
		}
		if (entry === undefined) {
			continue;
		}
		const eq = entry.indexOf('=');
		if (eq !== -1 && entry.slice(0, eq).trim() === key) {
			return entry.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
		}
	}
	return undefined;
}

export function hasFlag(args: readonly string[], name: string): boolean {
	for (const arg of args) {
		if (arg === '--') {
			return false;
		}
		if (arg === name || arg.startsWith(`${name}=`)) {
			return true;
		}
	}
	return false;
}

// Narrow check so client help/version runs offline without letting flag values or `--` args bypass the proxy.
export function isClientMetaCommand(client: 'claude' | 'codex', args: readonly string[]): boolean {
	if (args.length === 1) {
		const versions = client === 'claude' ? ['--version', '-v', '-V'] : ['--version', '-V'];
		if (versions.includes(args[0]!)) {
			return true;
		}
	}
	if (client === 'codex' && args[0] === 'help') {
		return true;
	}
	for (const arg of args) {
		if (arg === '--') {
			return false;
		}
		if (arg === '-h' || arg === '--help') {
			return true;
		}
		if (arg.startsWith('-')) {
			return false;
		}
	}
	return false;
}

// Bare Claude Code aliases (sonnet, opus[1m], ...) are resolved by Claude Code itself.
const CLAUDE_ALIAS = /^[a-z]+(\[1m\])?$/;

function pickHighest(models: readonly OpenAIModel[]): OpenAIModel | undefined {
	return [...models].sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }))[0];
}

export function defaultClaudeModel(catalog: readonly OpenAIModel[]): OpenAIModel | undefined {
	return pickHighest(catalog.filter(m => m.id.startsWith('claude-sonnet')))
		?? pickHighest(catalog.filter(m => m.id.startsWith('claude-')))
		?? pickHighest(catalog);
}

export function defaultCodexModel(catalog: readonly OpenAIModel[]): OpenAIModel | undefined {
	const usable = catalog.filter(m => m.supported_endpoints.includes('/responses'));
	return pickHighest(usable.filter(m => m.id.startsWith('gpt-'))) ?? pickHighest(usable);
}

export function claudeEnv(base: NodeJS.ProcessEnv, proxy: Proxy, catalog: readonly OpenAIModel[], model: string | undefined): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	delete env.ANTHROPIC_API_KEY;
	env.ANTHROPIC_BASE_URL = proxy.url;
	env.ANTHROPIC_AUTH_TOKEN = proxy.apiKey ?? 'unused';
	env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ??= '1';
	const opus = pickHighest(catalog.filter(m => m.id.startsWith('claude-opus')));
	const sonnet = pickHighest(catalog.filter(m => m.id.startsWith('claude-sonnet')));
	const haiku = pickHighest(catalog.filter(m => m.id.startsWith('claude-haiku')));
	if (opus) {
		env.ANTHROPIC_DEFAULT_OPUS_MODEL ??= opus.id;
	}
	if (sonnet) {
		env.ANTHROPIC_DEFAULT_SONNET_MODEL ??= sonnet.id;
	}
	if (haiku) {
		env.ANTHROPIC_DEFAULT_HAIKU_MODEL ??= haiku.id;
	}
	const fallback = defaultClaudeModel(catalog);
	if (fallback) {
		env.ANTHROPIC_DEFAULT_MODEL ??= fallback.id;
	}
	let chosen = model ?? env.ANTHROPIC_MODEL;
	if (!chosen && fallback) {
		env.ANTHROPIC_MODEL = fallback.id;
		chosen = fallback.id;
	}
	if (chosen && !CLAUDE_ALIAS.test(chosen)) {
		const entry = catalog.find(m => normalizeModelId(m.id) === normalizeModelId(chosen));
		if (!entry) {
			// Name the env var rather than echoing its value.
			throw new Error(`${model ? `--model ${model}` : 'ANTHROPIC_MODEL'} not found in catalog. Available:\n  ${catalog.map(m => m.id).join('\n  ')}`);
		}
		if (!chosen.startsWith('claude-') && entry.context_window) {
			env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ??= String(entry.context_window);
		}
	}
	return env;
}

export interface ClaudeSettings {
	readonly env: { readonly ANTHROPIC_BASE_URL: string };
	readonly modelPicker?: {
		readonly replaceBuiltInOptions: true;
		readonly options: readonly { readonly model: string; readonly label: string; readonly description?: string }[];
	};
}

// Process-scoped --settings payload: pre-fills /model from Copilot and overrides any ANTHROPIC_BASE_URL in settings.json without writing secrets to disk.
export function claudeSettings(proxy: Proxy, catalog: readonly OpenAIModel[]): ClaudeSettings {
	const options = catalog.map(m => {
		const parts = [
			m.owned_by && m.owned_by !== 'unknown' ? m.owned_by : '',
			m.context_window ? `${Math.round(m.context_window / 1_000)}k` : '',
		].filter(Boolean);
		return {
			model: m.id,
			label: m.id,
			...(parts.length > 0 ? { description: parts.join(', ') } : {}),
		};
	});
	return {
		env: { ANTHROPIC_BASE_URL: proxy.url },
		...(options.length > 0 ? { modelPicker: { replaceBuiltInOptions: true, options } } : {}),
	};
}

export async function writeClaudeSettings(proxy: Proxy, catalog: readonly OpenAIModel[]): Promise<{ readonly file: string; cleanup(): Promise<void> }> {
	const dir = await mkdtemp(path.join(tmpdir(), 'claudia-'));
	const file = path.join(dir, 'settings.json');
	try {
		await writeFile(file, JSON.stringify(claudeSettings(proxy, catalog)), { mode: 0o600 });
	} catch (err) {
		await rm(dir, { recursive: true, force: true });
		throw err;
	}
	return { file, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

// Pass provider config via unquoted -c flags so config.toml is untouched and Windows .cmd shims need no quoting.
export function codexArgs(proxy: Proxy, args: readonly string[], defaultModel?: string): string[] {
	const overrides: Record<string, string> = {
		'model_provider': 'claudia',
		'model_providers.claudia.name': 'claudia',
		'model_providers.claudia.base_url': `${proxy.url}/v1`,
		'model_providers.claudia.wire_api': 'responses',
		'model_providers.claudia.env_key': 'OPENAI_API_KEY',
		'model_providers.claudia.requires_openai_auth': 'false',
		'model_providers.claudia.supports_websockets': 'false',
		...(defaultModel ? { model: defaultModel } : {}),
	};
	return [...Object.entries(overrides).flatMap(([key, value]) => ['-c', `${key}=${value}`]), ...args];
}

export function codexEnv(base: NodeJS.ProcessEnv, proxy: Proxy, catalog: readonly OpenAIModel[], model: string | undefined): NodeJS.ProcessEnv {
	if (model) {
		const entry = catalog.find(m => normalizeModelId(m.id) === normalizeModelId(model));
		if (!entry?.supported_endpoints.includes('/responses')) {
			const usable = catalog.filter(m => m.supported_endpoints.includes('/responses')).map(m => m.id);
			throw new Error(`--model ${model} ${entry ? 'does not support /responses' : 'not found in catalog'}. Usable:\n  ${usable.join('\n  ')}`);
		}
	}
	return { ...base, OPENAI_API_KEY: proxy.apiKey ?? 'unused' };
}

export function runClient(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
	return new Promise((resolve, reject) => {
		const file = process.platform === 'win32' ? findOnWindowsPath(command, env) : command;
		if (!file) {
			reject(new Error(`${command} not found on PATH`));
			return;
		}
		const shell = /\.(cmd|bat)$/i.test(file);
		const child = spawn(shell ? quoteForCmd(file) : file, shell ? args.map(quoteForCmd) : args, { stdio: 'inherit', env, shell });
		const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGTERM'] : ['SIGTERM', 'SIGHUP'];
		const forwarders = signals.map(signal => [signal, () => {
			try {
				child.kill(signal);
			} catch { /* child already exited */ }
		}] as const);
		const detach = () => {
			for (const [signal, fn] of forwarders) {
				process.off(signal, fn);
			}
		};
		child.once('error', (err: NodeJS.ErrnoException) => {
			detach();
			reject(err.code === 'ENOENT' ? new Error(`${command} not found on PATH`) : err);
		});
		// Attach exit and signal forwarding only after spawn succeeds so a failed spawn cannot race with the error handler.
		child.once('spawn', () => {
			for (const [signal, fn] of forwarders) {
				process.on(signal, fn);
			}
			child.once('exit', (code, signal) => {
				detach();
				resolve(code ?? (signal ? 1 : 0));
			});
		});
	});
}

// spawn() on Windows skips .cmd shims on PATH; resolve via PATHEXT first.
function findOnWindowsPath(command: string, env: NodeJS.ProcessEnv): string | undefined {
	if (/[\\/]/.test(command)) {
		return existsSync(command) ? command : undefined;
	}
	const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';');
	for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
		const found = extensions.map(ext => path.join(dir, command + ext.toLowerCase())).find(candidate => existsSync(candidate));
		if (found) {
			return found;
		}
	}
	return undefined;
}

// shortcut: MSVC argv quoting only; cmd.exe metacharacters (%, ^, &) are not escaped.
export function quoteForCmd(arg: string): string {
	if (!/[\s"]/.test(arg)) {
		return arg;
	}
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}
