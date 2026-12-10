import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { cleanEnv, freePort, REPO_ROOT, run, startFakeCapi, type FakeCapi } from './harness.ts';

const CLI = path.join(REPO_ROOT, 'src', 'cli.ts');
const LAUNCHERS = {
	claude: path.join(import.meta.dirname, 'node_modules', '@anthropic-ai', 'claude-code', 'cli-wrapper.cjs'),
	codex: path.join(import.meta.dirname, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
};

// Put a shim on PATH backed by the npm package launcher; writes a marker to prove it ran instead of a global binary.
async function onPath(workspace: string, client: keyof typeof LAUNCHERS): Promise<{ bin: string; marker: string }> {
	const bin = path.join(workspace, 'bin');
	const marker = path.join(bin, `${client}-shim-ran`);
	await mkdir(bin);
	if (process.platform === 'win32') {
		await writeFile(path.join(bin, `${client}.cmd`), `@echo ran> "${marker}"\r\n@"${process.execPath}" "${LAUNCHERS[client]}" %*\r\n`);
	} else {
		const shim = path.join(bin, client);
		await writeFile(shim, `#!/bin/sh\necho ran > "${marker}"\nexec "${process.execPath}" "${LAUNCHERS[client]}" "$@"\n`);
		await chmod(shim, 0o755);
	}
	return { bin, marker };
}

describe('claudia claude', () => {
	let capi: FakeCapi;
	let workspace: string;
	let note: string;
	let marker: string;
	let env: NodeJS.ProcessEnv;

	before(async () => {
		capi = await startFakeCapi();
		workspace = await mkdtemp(path.join(os.tmpdir(), 'claudia-e2e-'));
		note = path.join(workspace, 'note.txt');
		await writeFile(note, 'the secret word is mango\n');
		const shim = await onPath(workspace, 'claude');
		marker = shim.marker;
		env = cleanEnv({
			PATH: `${shim.bin}${path.delimiter}${process.env.PATH ?? ''}`,
			GITHUB_TOKEN: 'gho_e2e',
			CLAUDIA_CAPI_URL: capi.url,
			CLAUDIA_PORT: String(await freePort()), // nothing listens there, so the launcher must bring its own proxy
			CLAUDE_CONFIG_DIR: path.join(workspace, '.claude'),
		});
	});
	after(async () => {
		await capi.close();
		await rm(workspace, { recursive: true, force: true });
	});

	test('starts a private proxy and runs Claude Code with --model', async () => {
		const { code, stdout, stderr } = await run(process.execPath, [
			CLI, 'claude', '--model', 'gpt-mock', '-p', `Read the file \`${note}\` and tell me the secret word.`, '--output-format', 'json', '--allowedTools', 'Read',
		], { cwd: workspace, env });
		assert.equal(code, 0, stderr);
		assert.ok(existsSync(marker), 'launcher did not invoke the PATH shim');
		const result = JSON.parse(stdout) as { is_error: boolean; result: string };
		assert.equal(result.is_error, false, stdout);
		assert.match(result.result, /mango/);
		const turns = capi.requests.filter(request => request.body.model === 'gpt-mock');
		assert.ok(turns.length >= 2, `expected a tool round, saw ${turns.length} request(s)`);
		assert.deepEqual([...new Set(turns.map(request => request.path))], ['/responses']);
	});

	test('auto-picks a catalog model when --model is omitted', async () => {
		const { code, stdout, stderr } = await run(process.execPath, [
			CLI, 'claude', '-p', `Read the file \`${note}\` and tell me the secret word.`, '--output-format', 'json', '--allowedTools', 'Read',
		], { cwd: workspace, env });
		assert.equal(code, 0, stderr);
		const result = JSON.parse(stdout) as { is_error: boolean; result: string };
		assert.equal(result.is_error, false, stdout);
		assert.match(result.result, /mango/);
		assert.ok(capi.requests.some(request => request.path === '/v1/messages' && request.body.model === 'claude-mock'));
	});

	test('overrides conflicting user settings.json via process-scoped --settings without modifying it', async () => {
		const configDir = path.join(workspace, '.claude-conflict');
		await mkdir(configDir);
		const userSettingsFile = path.join(configDir, 'settings.json');
		const original = JSON.stringify({ model: 'claude-fable-5-1', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } });
		await writeFile(userSettingsFile, original);
		const { code, stdout, stderr } = await run(process.execPath, [
			CLI, 'claude', '-p', 'hi', '--output-format', 'json',
		], { cwd: workspace, env: { ...env, CLAUDE_CONFIG_DIR: configDir } });
		assert.equal(code, 0, stderr);
		const result = JSON.parse(stdout) as { is_error: boolean; result: string };
		assert.equal(result.is_error, false, stdout);
		assert.match(result.result, /PONG/);
		assert.equal(await readFile(userSettingsFile, 'utf8'), original, 'user settings.json must not be modified');
	});

	test('passes --version through without starting the proxy or touching CAPI', async () => {
		const requestsBefore = capi.requests.length;
		const { code, stdout, stderr } = await run(process.execPath, [CLI, 'claude', '--version'], {
			cwd: workspace,
			env: { ...env, GITHUB_TOKEN: 'invalid\nvalue', CLAUDIA_CAPI_URL: 'http://127.0.0.1:1' },
		});
		assert.equal(code, 0, stderr);
		assert.match(stdout, /\d+\.\d+\.\d+/);
		assert.equal(capi.requests.length, requestsBefore);
	});

	test('rejects unknown models before starting Claude Code', async () => {
		const requestsBefore = capi.requests.length;
		const { code, stderr } = await run(process.execPath, [CLI, 'claude', '--model', 'gpt-7', '-p', 'hi'], { cwd: workspace, env });
		assert.equal(code, 1);
		assert.match(stderr, /not found in catalog[\s\S]*gpt-mock/);
		assert.deepEqual(capi.requests.slice(requestsBefore).map(request => request.path), ['/models']);
	});
});

describe('claudia codex', () => {
	let capi: FakeCapi;
	let workspace: string;
	let marker: string;
	let env: NodeJS.ProcessEnv;

	before(async () => {
		capi = await startFakeCapi();
		workspace = await mkdtemp(path.join(os.tmpdir(), 'claudia-e2e-'));
		const codexHome = path.join(workspace, '.codex');
		await mkdir(codexHome); // Codex requires CODEX_HOME to exist
		const shim = await onPath(workspace, 'codex');
		marker = shim.marker;
		env = cleanEnv({
			PATH: `${shim.bin}${path.delimiter}${process.env.PATH ?? ''}`,
			GITHUB_TOKEN: 'gho_e2e',
			CLAUDIA_CAPI_URL: capi.url,
			CLAUDIA_PORT: String(await freePort()),
			CODEX_HOME: codexHome,
		});
	});
	after(async () => {
		await capi.close();
		await rm(workspace, { recursive: true, force: true });
	});

	test('passes provider overrides via -c and runs a turn through /responses', async () => {
		const lastMessage = path.join(workspace, 'last-message.txt');
		const { code, stderr } = await run(process.execPath, [
			CLI, 'codex', 'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-m', 'gpt-mock', '--output-last-message', lastMessage, 'Reply with exactly: PONG',
		], { cwd: workspace, env });
		assert.equal(code, 0, stderr);
		assert.ok(existsSync(marker), 'launcher did not invoke the PATH shim');
		assert.match(await readFile(lastMessage, 'utf8'), /PONG/);
		const turns = capi.requests.filter(request => request.body.model === 'gpt-mock');
		assert.ok(turns.length >= 1, 'Codex never reached fake CAPI');
		assert.deepEqual([...new Set(turns.map(request => request.path))], ['/responses']);
	});

	test('auto-picks a Responses model when -m is omitted', async () => {
		const lastMessage = path.join(workspace, 'last-default.txt');
		const { code, stderr } = await run(process.execPath, [
			CLI, 'codex', 'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--output-last-message', lastMessage, 'Reply with exactly: PONG',
		], { cwd: workspace, env });
		assert.equal(code, 0, stderr);
		assert.match(await readFile(lastMessage, 'utf8'), /PONG/);
	});

	test('translates non-Responses models (claude-mock) through /chat/completions', async () => {
		const lastMessage = path.join(workspace, 'last-claude.txt');
		const firstRequest = capi.requests.length;
		const { code, stderr } = await run(process.execPath, [
			CLI, 'codex', 'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-m', 'claude-mock', '--output-last-message', lastMessage, 'Reply with exactly: PONG',
		], { cwd: workspace, env });
		assert.equal(code, 0, stderr);
		assert.match(await readFile(lastMessage, 'utf8'), /PONG/);
		const turns = capi.requests.slice(firstRequest).filter(request => request.body.model === 'claude-mock');
		assert.ok(turns.length >= 1, 'Codex never reached fake CAPI for claude-mock');
		assert.deepEqual([...new Set(turns.map(request => request.path))], ['/chat/completions']);
	});

	test('rejects unknown models before starting Codex', async () => {
		const requestsBefore = capi.requests.length;
		const { code, stderr } = await run(process.execPath, [CLI, 'codex', 'exec', '-m', 'gpt-7', 'hi'], { cwd: workspace, env });
		assert.equal(code, 1);
		assert.match(stderr, /not found in catalog[\s\S]*gpt-mock/);
		assert.deepEqual(capi.requests.slice(requestsBefore).map(request => request.path), ['/models']);
	});

	test('passes --version and exec --help through without starting the proxy', async () => {
		const requestsBefore = capi.requests.length;
		const offlineEnv = { ...env, GITHUB_TOKEN: 'invalid\nvalue', CLAUDIA_CAPI_URL: 'http://127.0.0.1:1' };
		const ver = await run(process.execPath, [CLI, 'codex', '--version'], { cwd: workspace, env: offlineEnv });
		assert.equal(ver.code, 0, ver.stderr);
		assert.match(ver.stdout, /codex/i);
		const help = await run(process.execPath, [CLI, 'codex', 'exec', '--help'], { cwd: workspace, env: offlineEnv });
		assert.equal(help.code, 0, help.stderr);
		assert.match(help.stdout, /Usage:/i);
		assert.equal(capi.requests.length, requestsBefore);
	});

	test('claudia models lists all models, --codex filters to /responses, and unknown flags exit 2', async () => {
		const all = await run(process.execPath, [CLI, 'models'], { cwd: workspace, env });
		assert.equal(all.code, 0, all.stderr);
		assert.deepEqual(all.stdout.trim().split(/\r?\n/), ['claude-mock', 'gpt-mock']);

		const codexOnly = await run(process.execPath, [CLI, 'models', '--codex'], { cwd: workspace, env });
		assert.equal(codexOnly.code, 0, codexOnly.stderr);
		assert.deepEqual(codexOnly.stdout.trim().split(/\r?\n/), ['gpt-mock']);

		const bad = await run(process.execPath, [CLI, 'models', '--bogus'], { cwd: workspace, env });
		assert.equal(bad.code, 2);
		assert.match(bad.stderr, /usage: claudia models/);
	});
});
