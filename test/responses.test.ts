import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { formatSse, messageToEvents, parseSse, type Message, type StreamEvent } from '../src/anthropic.ts';
import { clearCatalogCache } from '../src/catalog.ts';
import { loadConfig } from '../src/config.ts';
import { createUpstreamResolver } from '../src/github.ts';
import { silentLogger } from '../src/log.ts';
import { collectResponseObject, remapCodexAutoReview, responsesToChatRequest, responsesToMessagesRequest, streamEventsToResponses, type ResponsesRequest, type ResponsesSseEvent } from '../src/responses.ts';
import { createServer } from '../src/server.ts';

function events(...list: StreamEvent[]): AsyncIterable<StreamEvent> {
	return (async function* () {
		for (const item of list) {
			yield item;
		}
	})();
}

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
});

describe('responsesToChatRequest / responsesToMessagesRequest', () => {
	const req: ResponsesRequest = {
		model: 'claude-sonnet-5.5',
		instructions: 'Top sys.',
		max_output_tokens: 512,
		temperature: 0.4,
		parallel_tool_calls: false,
		tools: [
			{ type: 'function', name: 'exec_command', description: 'Run cmd', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
			{ type: 'custom', name: 'apply_patch', description: 'Apply patch' },
			{ type: 'namespace', name: 'multi_agent_v1' },
			{ type: 'web_search' },
		],
		tool_choice: { type: 'function', name: 'exec_command' },
		input: [
			{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Dev rule.' }] },
			{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect:' }, { type: 'input_image', image_url: 'data:image/png;base64,AA' }] },
			{ type: 'reasoning', id: 'rs_1' },
			{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Running.' }] },
			{ type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' },
			{ type: 'function_call_output', call_id: 'call_1', output: 'note.txt' },
		],
	};

	test('responsesToChatRequest merges assistant text + tool calls, drops reasoning/non-function tools, and maps images', () => {
		const body = responsesToChatRequest(req) as Record<string, any>;
		assert.deepEqual(body.messages, [
			{ role: 'system', content: 'Top sys.' },
			{ role: 'system', content: 'Dev rule.' },
			{ role: 'user', content: [{ type: 'text', text: 'Inspect:' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
			{ role: 'assistant', content: 'Running.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"ls"}' } }] },
			{ role: 'tool', tool_call_id: 'call_1', content: 'note.txt' },
		]);
		assert.equal(body.tools.length, 2);
		assert.equal(body.tools[0].function.name, 'exec_command');
		assert.equal(body.tools[1].function.name, 'apply_patch');
		assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'exec_command' } });
		assert.equal(body.parallel_tool_calls, false);
		assert.equal(body.max_tokens, 512);
		assert.equal(body.stream, true);
	});

	test('responsesToMessagesRequest maps developer instructions, base64 images, tools, and defaults max_tokens when omitted', () => {
		const { max_output_tokens: _, ...withoutMax } = req;
		const body = responsesToMessagesRequest(withoutMax) as Record<string, any>;
		assert.equal(body.system, 'Top sys.\n\nDev rule.');
		assert.equal(body.max_tokens, 16_384);
		assert.deepEqual(body.messages, [
			{ role: 'user', content: [{ type: 'text', text: 'Inspect:' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } }] },
			{ role: 'assistant', content: [{ type: 'text', text: 'Running.' }, { type: 'tool_use', id: 'call_1', name: 'exec_command', input: { cmd: 'ls' } }] },
			{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'note.txt' }] },
		]);
		assert.deepEqual(body.tool_choice, { type: 'tool', name: 'exec_command', disable_parallel_tool_use: true });
		const noneChoice = responsesToMessagesRequest({ ...withoutMax, tool_choice: 'none', parallel_tool_calls: false }) as Record<string, any>;
		assert.deepEqual(noneChoice.tool_choice, { type: 'none' });
	});
});

describe('streamEventsToResponses / collectResponseObject', () => {
	test('emits monotonic sequence_number Responses SSE for text + tool calls and folds into a response object', async () => {
		const out: ResponsesSseEvent[] = [];
		const stream = streamEventsToResponses(events(
			{ type: 'message_start', message: { id: 'msg_7', type: 'message', role: 'assistant', model: 'claude-sonnet-5.5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } } },
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
			{ type: 'content_block_stop', index: 0 },
			{ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_2', name: 'exec_command', input: {} } },
			{ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"cmd":"pwd"}' } },
			{ type: 'content_block_stop', index: 1 },
			{ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 4 } },
			{ type: 'message_stop' },
		), 'claude-sonnet-5.5');
		for await (const ev of stream) {
			out.push(ev);
		}
		assert.deepEqual(out.map(e => e.sequence_number), out.map((_, i) => i));
		assert.equal(out[0]?.type, 'response.created');
		assert.equal(out.at(-1)?.type, 'response.completed');

		const folded = await collectResponseObject((async function* () { yield* out; })()) as Record<string, any>;
		assert.equal(folded.id, 'resp_7');
		assert.equal(folded.status, 'completed');
		assert.equal(folded.output.length, 2);
		assert.equal(folded.output[0].content[0].text, 'Hi');
		assert.equal(folded.output[1].type, 'function_call');
		assert.equal(folded.output[1].call_id, 'call_2');
		assert.equal(folded.output[1].arguments, '{"cmd":"pwd"}');
		assert.deepEqual(folded.usage, {
			input_tokens: 12, input_tokens_details: { cached_tokens: 4 },
			output_tokens: 8, output_tokens_details: { reasoning_tokens: 0 },
			total_tokens: 20,
		});
	});

	test('maps max_tokens to response.incomplete and error events to response.failed', async () => {
		const folded = await collectResponseObject(streamEventsToResponses(events(
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cut' } },
			{ type: 'content_block_stop', index: 0 },
			{ type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { input_tokens: 1, output_tokens: 2 } },
		), 'm')) as Record<string, any>;
		assert.equal(folded.status, 'incomplete');
		assert.deepEqual(folded.incomplete_details, { reason: 'max_output_tokens' });

		await assert.rejects(
			collectResponseObject(streamEventsToResponses(events({ type: 'error', error: { type: 'api_error', message: 'overloaded' } }), 'm')),
			/overloaded/,
		);
	});

	test('adds Anthropic cached tokens into Responses input_tokens, restores custom_tool_call, and marks truncated streams incomplete', async () => {
		const withCache = await collectResponseObject(streamEventsToResponses(events(
			{ type: 'message_start', message: { id: 'msg_c', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 500, cache_creation_input_tokens: 40 } } },
			{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_p', name: 'apply_patch', input: {} } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"input":"*** Begin Patch"}' } },
			{ type: 'content_block_stop', index: 0 },
			{ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { input_tokens: 10, output_tokens: 7 } },
			{ type: 'message_stop' },
		), 'm', { addCacheToInputTokens: true, customToolNames: new Set(['apply_patch']) })) as Record<string, any>;
		assert.equal(withCache.usage.input_tokens, 550);
		assert.equal(withCache.usage.input_tokens_details.cached_tokens, 500);
		assert.equal(withCache.usage.total_tokens, 557);
		assert.equal(withCache.output[0].type, 'custom_tool_call');
		assert.equal(withCache.output[0].input, '*** Begin Patch');

		const cutOff = await collectResponseObject(streamEventsToResponses(events(
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } },
		), 'm')) as Record<string, any>;
		assert.equal(cutOff.status, 'incomplete');
		assert.deepEqual(cutOff.incomplete_details, { reason: 'stream_truncated' });
	});
});

describe('/v1/responses translation on server', () => {
	let capi: { url: string; requests: { path: string; body: any }[]; close: () => Promise<void> };
	let proxy: { url: string; close: () => Promise<void> };

	before(async () => {
		clearCatalogCache();
		const requests: { path: string; body: any }[] = [];
		const capiServer = http.createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on('data', c => chunks.push(c));
			req.on('end', () => {
				const raw = Buffer.concat(chunks).toString('utf8');
				const body = raw ? JSON.parse(raw) : {};
				requests.push({ path: req.url ?? '', body });
				if (req.url === '/models') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({
						data: [
							{ id: 'gpt-6-astra', vendor: 'OpenAI', capabilities: { type: 'chat' }, supported_endpoints: ['/responses'] },
							{ id: 'gemini-4-argon', vendor: 'Google', capabilities: { type: 'chat' }, supported_endpoints: ['/chat/completions'] },
							{ id: 'claude-msg-only', vendor: 'Anthropic', capabilities: { type: 'chat' }, supported_endpoints: ['/v1/messages'] },
						],
					}));
					return;
				}
				if (req.url === '/chat/completions') {
					res.writeHead(200, { 'Content-Type': 'text/event-stream' });
					res.write('data: {"id":"c1","choices":[{"delta":{"content":"from-chat"},"finish_reason":"stop"}]}\n\n');
					res.write('data: {"id":"c1","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n');
					res.end('data: [DONE]\n\n');
					return;
				}
				if (req.url === '/v1/messages') {
					res.writeHead(200, { 'Content-Type': 'text/event-stream' });
					const msg: Message = { id: 'msg_m1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'from-messages' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 2 } };
					res.end(messageToEvents(msg).map(formatSse).join(''));
					return;
				}
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ id: 'direct_resp', model: body.model }));
			});
		});
		await new Promise<void>(r => capiServer.listen(0, '127.0.0.1', r));
		capi = { url: `http://127.0.0.1:${(capiServer.address() as AddressInfo).port}`, requests, close: () => new Promise(d => capiServer.close(() => d())) };

		const config = loadConfig({ GITHUB_TOKEN: 'gho_test', CLAUDIA_CAPI_URL: capi.url });
		const server = createServer({ config, upstream: createUpstreamResolver(config, silentLogger), log: silentLogger });
		await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
		proxy = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(d => { server.closeAllConnections(); server.close(() => d()); }) };
	});
	after(async () => {
		await proxy.close();
		await capi.close();
		clearCatalogCache();
	});

	test('passes Responses models through (with codex-auto-review remap), translates Chat and Messages-only models', async () => {
		const native = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', body: JSON.stringify({ model: 'gpt-6-astra', input: 'hi' }) });
		assert.deepEqual(await native.json(), { id: 'direct_resp', model: 'gpt-6-astra' });
		assert.equal(capi.requests.at(-1)?.path, '/responses');

		const review = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', body: JSON.stringify({ model: 'codex-auto-review', input: 'review' }) });
		assert.deepEqual(await review.json(), { id: 'direct_resp', model: 'gpt-6-astra' });

		const viaChat = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', body: JSON.stringify({ model: 'gemini-4-argon', input: 'hi' }) });
		const chatResp = await viaChat.json() as { status: string; output: { content: { text: string }[] }[]; usage: { total_tokens: number } };
		assert.equal(chatResp.status, 'completed');
		assert.equal(chatResp.output[0]?.content[0]?.text, 'from-chat');
		assert.equal(chatResp.usage.total_tokens, 5);
		assert.equal(capi.requests.at(-1)?.path, '/chat/completions');

		const viaMessages = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', body: JSON.stringify({ model: 'claude-msg-only', stream: true, input: 'hi' }) });
		assert.equal(viaMessages.headers.get('content-type'), 'text/event-stream');
		const evs: ResponsesSseEvent[] = [];
		for await (const frame of parseSse(viaMessages.body!)) {
			evs.push(JSON.parse(frame.data) as ResponsesSseEvent);
		}
		assert.equal(evs.find(e => e.type === 'response.output_text.delta')?.delta, 'from-messages');
		assert.equal(evs.at(-1)?.type, 'response.completed');
		assert.equal(capi.requests.at(-1)?.path, '/v1/messages');
	});
});
