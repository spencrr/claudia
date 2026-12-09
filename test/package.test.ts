import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');

test('package bin points at dist/cli.js and is declared once', async () => {
	const raw = await readFile(path.join(ROOT, 'package.json'), 'utf8');
	assert.equal(raw.match(/"bin"\s*:/g)?.length, 1);
	const pkg = JSON.parse(raw) as { bin: unknown; files: string[] };
	assert.deepEqual(pkg.bin, { claudia: 'dist/cli.js' });
	assert.ok(pkg.files.includes('dist'));
});

// Node disables TS type-stripping inside node_modules; verify the emitted JS runs from there with an LF shebang.
test('built dist/cli.js runs from inside node_modules with LF shebang', async () => {
	const cli = await readFile(path.join(ROOT, 'dist', 'cli.js'), 'utf8');
	assert.ok(cli.startsWith('#!/usr/bin/env node\n'), 'dist/cli.js must start with an LF shebang');
	const tmp = await mkdtemp(path.join(os.tmpdir(), 'claudia-pkg-'));
	try {
		const installed = path.join(tmp, 'node_modules', 'claudia');
		await mkdir(installed, { recursive: true });
		await cp(path.join(ROOT, 'dist'), path.join(installed, 'dist'), { recursive: true });
		await cp(path.join(ROOT, 'package.json'), path.join(installed, 'package.json'));
		const { stdout } = await execFileAsync(process.execPath, [path.join(installed, 'dist', 'cli.js'), '--help']);
		assert.match(stdout, /usage: claudia/);
		const ver = await execFileAsync(process.execPath, [path.join(installed, 'dist', 'cli.js'), '--version']);
		assert.match(ver.stdout, /^claudia \d+\.\d+\.\d+/);
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});
