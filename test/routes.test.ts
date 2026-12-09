import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { silentLogger } from '../src/log.ts';
import type { CapiModel } from '../src/catalog.ts';
import { hasVisionContent, inferenceHeaders, inferInitiator, upstreamHeaders, type ProxyContext } from '../src/proxy.ts';
import { createResponsesHandler, remapCodexAutoReview, toOpenAIModelList } from '../src/routes.ts';

function context(overrides: Partial<ProxyContext> = {}): ProxyContext {
	return {
		config: loadConfig({}),
		session: { token: 'gho_test', apiUrl: 'https://capi.test', login: undefined, plan: undefined },
		log: silentLogger,
		requestId: 'req-1',
		fetch: globalThis.fetch,
		...overrides,
	};
}

describe('toOpenAIModelList', () => {
	const models: CapiModel[] = [
		{ id: 'gpt-5.6-sol', vendor: 'OpenAI', capabilities: { type: 'chat', limits: { max_context_window_tokens: 1050000, max_output_tokens: 128000 }, supports: { tool_calls: true, vision: false } }, supported_endpoints: ['/responses', 'ws:/responses'] },
		{ id: 'claude-sonnet-5.5', vendor: 'Anthropic', capabilities: { type: 'chat' }, supported_endpoints: ['/v1/messages', '/chat/completions'] },
		{ id: 'gpt-4.1', vendor: 'Azure OpenAI', capabilities: { type: 'chat' } },
		{ id: 'text-embedding-3-small', vendor: 'Azure OpenAI', capabilities: { type: 'embeddings' } },
		{ id: 'mystery' },
	];

	test('keeps only chat models, sorted, in OpenAI shape', () => {
		const list = toOpenAIModelList(models);
		assert.equal(list.object, 'list');
		assert.deepEqual(list.data.map(m => m.id), ['claude-sonnet-5.5', 'gpt-4.1', 'gpt-5.6-sol']);
		for (const model of list.data) {
			assert.equal(model.object, 'model');
			assert.equal(typeof model.created, 'number');
		}
	});

	test('normalizes vendor into owned_by and relays endpoint hints', () => {
		const byId = Object.fromEntries(toOpenAIModelList(models).data.map(m => [m.id, m]));
		assert.equal(byId['gpt-4.1']?.owned_by, 'azure-openai');
		assert.deepEqual(byId['gpt-4.1']?.supported_endpoints, []);
		assert.deepEqual(byId['gpt-5.6-sol']?.supported_endpoints, ['/responses', 'ws:/responses']);
		assert.equal(byId['gpt-5.6-sol']?.context_window, 1050000);
		assert.equal(byId['gpt-5.6-sol']?.max_output_tokens, 128000);
		assert.equal(byId['gpt-5.6-sol']?.tool_calls, true);
		assert.equal(byId['gpt-5.6-sol']?.vision, false);
		for (const key of ['context_window', 'max_output_tokens', 'tool_calls', 'vision']) {
			assert.equal(key in (byId['gpt-4.1'] ?? {}), false, `${key} omitted when CAPI does not report it`);
		}
	});
});

describe('upstreamHeaders', () => {
	test('sends the bearer token, client identity and the default integration id', () => {
		const headers = upstreamHeaders(context());
		assert.equal(headers['Authorization'], 'Bearer gho_test');
		assert.match(headers['User-Agent'] ?? '', /^claudia\//);
		assert.equal(headers['X-Request-Id'], 'req-1');
		assert.equal(headers['Copilot-Integration-Id'], 'vscode-chat');
	});

	test('omits Copilot-Integration-Id when disabled', () => {
		const headers = upstreamHeaders(context({ config: loadConfig({ CLAUDIA_INTEGRATION_ID: 'none' }) }));
		assert.equal('Copilot-Integration-Id' in headers, false);
	});
});

describe('inferenceHeaders', () => {
	test('infers user vs agent initiator across Messages, Chat, and Responses bodies', () => {
		assert.equal(inferInitiator({ messages: [{ role: 'user', content: 'hi' }] }), 'user');
		assert.equal(inferInitiator({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'text', text: '<system-reminder>' }] }] }), 'agent');
		assert.equal(inferInitiator({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: null }, { role: 'tool', tool_call_id: 'c1', content: 'ok' }] }), 'agent');
		assert.equal(inferInitiator({ input: 'hi' }), 'user');
		assert.equal(inferInitiator({ input: [{ type: 'message', role: 'user', content: 'hi' }] }), 'user');
		assert.equal(inferInitiator({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }), 'user');
		assert.equal(inferInitiator({ input: [{ role: 'user', content: 'hi' }, { type: 'function_call_output', call_id: 'c1', output: 'ok' }] }), 'agent');
		assert.equal(inferInitiator({ input: [{ role: 'user', content: 'hi' }, { type: 'message', role: 'developer', content: 'sys' }] }), 'agent');
		assert.equal(inferInitiator({ model: 'gpt-4.1' }), undefined);
	});

	test('detects vision content across all wire formats including tool_result images', () => {
		assert.equal(hasVisionContent({ messages: [{ role: 'user', content: 'text only' }] }), false);
		assert.equal(hasVisionContent({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://x/a.png' } }] }] }), true);
		assert.equal(hasVisionContent({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'url', url: 'https://x/a.png' } }] }] }] }), true);
		assert.equal(hasVisionContent({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }] }), true);
		assert.equal(hasVisionContent({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA' }] }] }), true);
		assert.equal(hasVisionContent({ input: [{ type: 'function_call_output', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AA' }] }] }), true);
	});

	test('returns combined headers and ignores invalid JSON', () => {
		assert.deepEqual(inferenceHeaders(JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'image' }] }] })), { 'X-Initiator': 'user', 'Copilot-Vision-Request': 'true' });
		assert.deepEqual(inferenceHeaders('not json'), {});
	});
});

describe('remapCodexAutoReview', () => {
	test('remaps codex-auto-review to the last primary model and leaves unknown/unparseable bodies alone', () => {
		const state: { lastModel?: string } = {};
		const beforePrimary = JSON.stringify({ model: 'codex-auto-review', input: 'r' });
		assert.deepEqual(remapCodexAutoReview(beforePrimary, state), { body: beforePrimary });

		const primary = JSON.stringify({ model: 'gpt-5.6-sol', input: 'hi' });
		assert.deepEqual(remapCodexAutoReview(primary, state), { body: primary });
		assert.equal(state.lastModel, 'gpt-5.6-sol');

		const remapped = remapCodexAutoReview(beforePrimary, state);
		assert.equal(remapped.remappedTo, 'gpt-5.6-sol');
		assert.deepEqual(JSON.parse(remapped.body), { model: 'gpt-5.6-sol', input: 'r' });

		assert.deepEqual(remapCodexAutoReview('not json', state), { body: 'not json' });
	});

	test('createResponsesHandler remaps codex-auto-review on the live route', async () => {
		const seen: string[] = [];
		const handler = createResponsesHandler();
		const ctx = context({
			fetch: (async (_url, init) => {
				seen.push(String(init?.body ?? ''));
				return Response.json({ ok: true });
			}) as typeof globalThis.fetch,
		});
		const call = (body: object) => handler({
			method: 'POST', path: '/responses', headers: new Headers(), body: async () => JSON.stringify(body), signal: new AbortController().signal,
		}, ctx);

		await call({ model: 'gpt-6-astra', input: 'hi' });
		await call({ model: 'codex-auto-review', input: 'review' });
		assert.deepEqual(seen.map(b => (JSON.parse(b) as { model: string }).model), ['gpt-6-astra', 'gpt-6-astra']);
	});
});
