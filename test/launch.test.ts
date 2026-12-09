import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { claudeEnv, claudeSettings, codexArgs, codexEnv, defaultClaudeModel, defaultCodexModel, ensureProxy, fetchCatalog, hasFlag, isClientMetaCommand, peekCodexConfig, peekModel, quoteForCmd, runClient, writeClaudeSettings, type Proxy } from '../src/launch.ts';
import type { OpenAIModel } from '../src/routes.ts';

const model = (id: string, extra: Partial<OpenAIModel> = {}): OpenAIModel => ({ id, object: 'model', created: 0, owned_by: 'x', supported_endpoints: [], ...extra });
const catalog = [model('claude-sonnet-5-5'), model('claude-haiku-4.5'), model('gpt-6-astra', { context_window: 1_050_000 }), model('gemini-4-argon')];
const proxy: Proxy = { url: 'http://127.0.0.1:1', apiKey: undefined, close() { } };

describe('peekModel', () => {
	test('reads --model / -m in all spellings and stops at --', () => {
		assert.equal(peekModel(['--model', 'gpt-6-astra', '--continue']), 'gpt-6-astra');
		assert.equal(peekModel(['-p', 'hi', '--model=gemini-4-argon']), 'gemini-4-argon');
		assert.equal(peekModel(['-m', 'grok-4.7']), 'grok-4.7');
		assert.equal(peekModel(['-m=gpt-5.6-sol']), 'gpt-5.6-sol');
		assert.equal(peekModel(['-mgpt-5.6-sol']), 'gpt-5.6-sol');
		assert.equal(peekModel(['-p', 'hi', '--', '--model', 'ignored']), undefined);
		assert.equal(peekModel(['-p', 'hi']), undefined);
		assert.equal(peekModel(['--model']), undefined);
	});
});

describe('peekCodexConfig', () => {
	test('reads -c / --config entries across Clap spellings and stops at --', () => {
		assert.equal(peekCodexConfig(['-c', 'model=gpt-5.6-sol'], 'model'), 'gpt-5.6-sol');
		assert.equal(peekCodexConfig(['-c', 'model = "gpt-5.6-sol"'], 'model'), 'gpt-5.6-sol');
		assert.equal(peekCodexConfig(['-cmodel=gpt-5.6-sol'], 'model'), 'gpt-5.6-sol');
		assert.equal(peekCodexConfig(['-c=model=gpt-5.6-sol'], 'model'), 'gpt-5.6-sol');
		assert.equal(peekCodexConfig(['--config', "model='gpt-5.6-sol'"], 'model'), 'gpt-5.6-sol');
		assert.equal(peekCodexConfig(['--config=model=gpt-5.6-sol'], 'model'), 'gpt-5.6-sol');
		assert.equal(peekCodexConfig(['-c', 'model_provider=claudia'], 'model'), undefined);
		assert.equal(peekCodexConfig(['--', '-c', 'model=gpt-5.6-sol'], 'model'), undefined);
	});
});

describe('hasFlag', () => {
	test('detects long flags in both spellings and stops at --', () => {
		assert.equal(hasFlag(['--settings', 'a.json', '-p', 'hi'], '--settings'), true);
		assert.equal(hasFlag(['--settings={}'], '--settings'), true);
		assert.equal(hasFlag(['-p', 'hi', '--', '--settings', 'a.json'], '--settings'), false);
		assert.equal(hasFlag(['-p', 'hi'], '--settings'), false);
	});
});

describe('isClientMetaCommand', () => {
	test('matches standalone version and subcommand help flags per client', () => {
		assert.equal(isClientMetaCommand('claude', ['--version']), true);
		assert.equal(isClientMetaCommand('claude', ['-v']), true);
		assert.equal(isClientMetaCommand('claude', ['-V']), true);
		assert.equal(isClientMetaCommand('claude', ['mcp', '--help']), true);
		assert.equal(isClientMetaCommand('codex', ['--version']), true);
		assert.equal(isClientMetaCommand('codex', ['-V']), true);
		assert.equal(isClientMetaCommand('codex', ['-v']), false);
		assert.equal(isClientMetaCommand('codex', ['help', 'exec']), true);
		assert.equal(isClientMetaCommand('codex', ['exec', '--help']), true);
		assert.equal(isClientMetaCommand('codex', ['debug', 'models', '-h']), true);
	});

	test('does not misfire on flag values, compound flags, or arguments after --', () => {
		assert.equal(isClientMetaCommand('claude', ['--model', '--help']), false);
		assert.equal(isClientMetaCommand('claude', ['-n', '-v']), false);
		assert.equal(isClientMetaCommand('claude', ['--', '--help']), false);
		assert.equal(isClientMetaCommand('claude', ['-p', '--help']), false);
		assert.equal(isClientMetaCommand('codex', ['-m', '--help']), false);
		assert.equal(isClientMetaCommand('codex', ['--model', 'x', '--version']), false);
		assert.equal(isClientMetaCommand('codex', ['--', '--help']), false);
	});
});

describe('claudeEnv', () => {
	test('sets proxy env vars and alias defaults', () => {
		const full = [model('claude-opus-5.5'), model('claude-haiku-4.5'), model('claude-haiku-5.5'), ...catalog];
		const env = claudeEnv({ PATH: '/bin', ANTHROPIC_API_KEY: 'sk-real' }, proxy, full, 'gpt-6-astra');
		assert.equal(env.PATH, '/bin');
		assert.equal(env.ANTHROPIC_API_KEY, undefined);
		assert.equal(env.ANTHROPIC_BASE_URL, proxy.url);
		assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'unused');
		assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
		assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-5.5');
		assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-5-5');
		assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'claude-haiku-5.5');
		assert.equal(env.ANTHROPIC_DEFAULT_MODEL, 'claude-sonnet-5-5');
		assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1050000');
	});

	test('preserves caller env overrides except proxy URL and token', () => {
		const base = {
			ANTHROPIC_BASE_URL: 'http://elsewhere', ANTHROPIC_AUTH_TOKEN: 'old', ANTHROPIC_MODEL: 'gemini-4-argon',
			ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-5-5', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '42',
		};
		const env = claudeEnv(base, { ...proxy, apiKey: 'k' }, catalog, undefined);
		assert.equal(env.ANTHROPIC_BASE_URL, proxy.url);
		assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'k');
		assert.equal(env.ANTHROPIC_MODEL, 'gemini-4-argon');
		assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'claude-sonnet-5-5');
		assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '0');
		assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '42');
	});

	test('handles Claude IDs, dated spellings, and bare aliases', () => {
		assert.equal(claudeEnv({}, proxy, catalog, 'claude-sonnet-5-5').CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
		assert.equal(claudeEnv({}, proxy, catalog, 'claude-sonnet-5.5-20260101').ANTHROPIC_BASE_URL, proxy.url);
		assert.equal(claudeEnv({}, proxy, catalog, 'opus[1m]').ANTHROPIC_BASE_URL, proxy.url);
		assert.equal(claudeEnv({}, proxy, [], undefined).ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
	});

	test('auto-picks a default catalog model when neither --model nor ANTHROPIC_MODEL is set', () => {
		const env = claudeEnv({}, proxy, [model('claude-sonnet-4.6'), model('claude-sonnet-5.5'), model('gpt-6-astra')], undefined);
		assert.equal(env.ANTHROPIC_MODEL, 'claude-sonnet-5.5');

		const nonClaude = claudeEnv({}, proxy, [model('gpt-6-astra', { context_window: 1_050_000 })], undefined);
		assert.equal(nonClaude.ANTHROPIC_MODEL, 'gpt-6-astra');
		assert.equal(nonClaude.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1050000');
	});

	test('rejects unknown concrete model IDs without echoing env values', () => {
		assert.throws(() => claudeEnv({}, proxy, catalog, 'gpt-7'), /--model gpt-7 not found in catalog[\s\S]*gpt-6-astra/);
		assert.throws(() => claudeEnv({ ANTHROPIC_MODEL: 'gpt-7' }, proxy, catalog, undefined), /^Error: ANTHROPIC_MODEL not found in catalog/);
	});
});

describe('claudeSettings / writeClaudeSettings', () => {
	test('pre-fills modelPicker from catalog and keeps secrets out of the settings payload', () => {
		const settings = claudeSettings({ ...proxy, apiKey: 's3cret' }, [
			model('claude-sonnet-5.5', { owned_by: 'anthropic', context_window: 1_000_000 }),
			model('gpt-6-astra', { owned_by: 'openai', context_window: 1_050_000 }),
			model('mystery', { owned_by: 'unknown' }),
		]);
		assert.deepEqual(settings.env, { ANTHROPIC_BASE_URL: proxy.url });
		assert.equal(JSON.stringify(settings).includes('s3cret'), false);
		assert.deepEqual(settings.modelPicker, {
			replaceBuiltInOptions: true,
			options: [
				{ model: 'claude-sonnet-5.5', label: 'claude-sonnet-5.5', description: 'anthropic, 1000k' },
				{ model: 'gpt-6-astra', label: 'gpt-6-astra', description: 'openai, 1050k' },
				{ model: 'mystery', label: 'mystery' },
			],
		});
		assert.equal(claudeSettings(proxy, []).modelPicker, undefined);
	});

	test('writes a temp settings file and removes it on cleanup', async () => {
		const { file, cleanup } = await writeClaudeSettings(proxy, catalog);
		try {
			const parsed = JSON.parse(await readFile(file, 'utf8')) as { env: { ANTHROPIC_BASE_URL: string }; modelPicker: { options: unknown[] } };
			assert.equal(parsed.env.ANTHROPIC_BASE_URL, proxy.url);
			assert.equal(parsed.modelPicker.options.length, catalog.length);
		} finally {
			await cleanup();
		}
		assert.equal(existsSync(file), false);
	});
});

describe('defaultClaudeModel / defaultCodexModel', () => {
	test('picks highest claude-sonnet, falling back to claude then any model', () => {
		assert.equal(defaultClaudeModel([model('claude-sonnet-4.6'), model('claude-sonnet-5.10'), model('claude-sonnet-5.2')])?.id, 'claude-sonnet-5.10');
		assert.equal(defaultClaudeModel([model('claude-haiku-5.5'), model('gpt-6-astra')])?.id, 'claude-haiku-5.5');
		assert.equal(defaultClaudeModel([model('gemini-4-argon')])?.id, 'gemini-4-argon');
		assert.equal(defaultClaudeModel([]), undefined);
	});

	test('picks highest Responses-capable gpt model, falling back to any Responses model then any model', () => {
		assert.equal(defaultCodexModel([
			model('gpt-5.3-codex', { supported_endpoints: ['/responses'] }),
			model('gpt-6-astra', { supported_endpoints: ['/responses'] }),
			model('grok-4.7', { supported_endpoints: ['/responses'] }),
			model('gpt-4.1', { supported_endpoints: ['/chat/completions'] }),
		])?.id, 'gpt-6-astra');
		assert.equal(defaultCodexModel([model('grok-4.7', { supported_endpoints: ['/responses'] })])?.id, 'grok-4.7');
		assert.equal(defaultCodexModel([model('claude-sonnet-5.5')])?.id, 'claude-sonnet-5.5');
		assert.equal(defaultCodexModel([]), undefined);
	});
});

describe('codexArgs / codexEnv', () => {
	const responsesCatalog = [...catalog, model('gpt-5.6-sol', { supported_endpoints: ['/responses'] })];

	test('prepends unquoted provider overrides and forwards args', () => {
		const args = codexArgs(proxy, ['exec', '-m', 'gpt-5.6-sol', 'hi']);
		assert.deepEqual(args.slice(-4), ['exec', '-m', 'gpt-5.6-sol', 'hi']);
		assert.ok(args.includes('model_providers.claudia.base_url=http://127.0.0.1:1/v1'));
		assert.ok(args.includes('model_providers.claudia.wire_api=responses'));
		assert.ok(!args.some(arg => arg.includes('"')));
		assert.ok(!args.some(arg => arg.startsWith('model=')));

		const withDefault = codexArgs(proxy, ['exec', 'hi'], 'gpt-5.6-sol');
		assert.ok(withDefault.includes('model=gpt-5.6-sol'));
		assert.deepEqual(withDefault.slice(-2), ['exec', 'hi']);
	});

	test('sets OPENAI_API_KEY, allows any catalog model, and rejects unknown models', () => {
		assert.equal(codexEnv({ OPENAI_API_KEY: 'sk-real' }, proxy, responsesCatalog, 'gpt-5.6-sol').OPENAI_API_KEY, 'unused');
		assert.equal(codexEnv({}, proxy, responsesCatalog, 'claude-sonnet-5-5').OPENAI_API_KEY, 'unused');
		assert.equal(codexEnv({}, { ...proxy, apiKey: 'k' }, responsesCatalog, undefined).OPENAI_API_KEY, 'k');
		assert.throws(() => codexEnv({}, proxy, responsesCatalog, 'gpt-7'), /not found in catalog[\s\S]*gpt-5\.6-sol/);
	});
});

describe('quoteForCmd', () => {
	test('applies MSVC argv quoting rules', () => {
		assert.equal(quoteForCmd('plain'), 'plain');
		assert.equal(quoteForCmd('C:\\Users\\x\\note.txt'), 'C:\\Users\\x\\note.txt');
		assert.equal(quoteForCmd('two words'), '"two words"');
		assert.equal(quoteForCmd('say "hi"'), '"say \\"hi\\""');
		assert.equal(quoteForCmd('back\\"slash'), '"back\\\\\\"slash"');
		assert.equal(quoteForCmd('dir with space\\'), '"dir with space\\\\"');
	});
});

describe('ensureProxy', () => {
	let otherServer: http.Server;
	let running: http.Server;
	let otherPort: number;
	let runningPort: number;

	before(async () => {
		otherServer = http.createServer((_, res) => res.end('ok'));
		running = http.createServer((_, res) => { res.setHeader('Server', 'claudia'); res.end('ok'); });
		await Promise.all([otherServer, running].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))));
		otherPort = (otherServer.address() as AddressInfo).port;
		runningPort = (running.address() as AddressInfo).port;
	});
	after(() => { otherServer.close(); running.close(); });

	test('reuses a running claudia on the configured port', async () => {
		const found = await ensureProxy(loadConfig({ GITHUB_TOKEN: 'gho_x', CLAUDIA_PORT: String(runningPort), CLAUDIA_API_KEY: 'k' }));
		assert.equal(found.url, `http://127.0.0.1:${runningPort}`);
		assert.equal(found.apiKey, 'k');
		found.close();
	});

	test('ignores non-claudia servers on the configured port and starts a private proxy', async () => {
		const capi = http.createServer((_, res) => res.end(JSON.stringify({ data: [{ id: 'claude-x', capabilities: { type: 'chat' } }] })));
		await new Promise<void>(resolve => capi.listen(0, '127.0.0.1', resolve));
		const capiUrl = `http://127.0.0.1:${(capi.address() as AddressInfo).port}`;
		const own = await ensureProxy(loadConfig({ GITHUB_TOKEN: 'gho_x', CLAUDIA_PORT: String(otherPort), CLAUDIA_CAPI_URL: capiUrl }));
		try {
			assert.notEqual(new URL(own.url).port, String(otherPort));
			assert.deepEqual((await fetchCatalog(own)).map(m => m.id), ['claude-x']);
			assert.equal((await fetch(`${own.url}/health`)).headers.get('server'), 'claudia');
		} finally {
			own.close();
			capi.close();
		}
	});
});

describe('runClient', () => {
	test('returns client exit code and reports missing executables', async () => {
		const before = process.listenerCount('SIGTERM');
		assert.equal(await runClient(process.execPath, ['-e', 'process.exit(3)'], process.env), 3);
		await assert.rejects(runClient('claudia-no-such-client', [], process.env), /not found on PATH/);
		assert.equal(process.listenerCount('SIGTERM'), before, 'signal forwarders detached after exit/error');
	});

	test('forwards SIGTERM to the running child process', async () => {
		const baseline = process.listenerCount('SIGTERM');
		const pending = runClient(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], process.env);
		for (let i = 0; i < 50 && process.listenerCount('SIGTERM') === baseline; i++) {
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		assert.equal(process.listenerCount('SIGTERM'), baseline + 1);
		process.emit('SIGTERM', 'SIGTERM');
		const code = await pending;
		assert.equal(code, 1);
		assert.equal(process.listenerCount('SIGTERM'), baseline);
	});
});
