import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { parseSse, type SseFrame } from '../src/anthropic.ts';
import { clearCatalogCache } from '../src/catalog.ts';
import { chatToResponsesRequest, collectChatCompletion, responsesToChatChunks, type ChatChunk, type ChatCompletionsRequest } from '../src/chat.ts';
import { loadConfig } from '../src/config.ts';
import { createUpstreamResolver } from '../src/github.ts';
import { silentLogger } from '../src/log.ts';
import { createServer } from '../src/server.ts';

function frames(...payloads: object[]): AsyncIterable<SseFrame> {
	return (async function* () {
		for (const payload of payloads) {
			yield { event: (payload as { type?: string }).type, data: JSON.stringify(payload) };
		}
	})();
}

describe('chatToResponsesRequest', () => {
	test('maps messages, tools, images, reasoning_effort, response_format, and clamps max_output_tokens', () => {
		const req: ChatCompletionsRequest = {
			model: 'gpt-6-astra',
			max_completion_tokens: 4,
			temperature: 0.3,
			reasoning_effort: 'high',
			parallel_tool_calls: false,
			response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object' }, strict: true } },
			tools: [{ type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: { type: 'object' }, strict: true } }],
			tool_choice: { type: 'function', function: { name: 'get_weather' } },
			messages: [
				{ role: 'system', content: 'Be brief.' },
				{ role: 'developer', content: 'Stay factual.' },
				{ role: 'user', content: [{ type: 'text', text: 'Look:' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
				{ role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] },
				{ role: 'tool', tool_call_id: 'call_1', content: '20C' },
			],
		};
		const body = chatToResponsesRequest(req) as Record<string, any>;
		assert.equal(body.instructions, 'Be brief.');
		assert.deepEqual(body.input, [
			{ role: 'developer', content: 'Stay factual.' },
			{ role: 'user', content: [{ type: 'input_text', text: 'Look:' }, { type: 'input_image', image_url: 'data:image/png;base64,AA' }] },
			{ role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] },
			{ type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' },
			{ type: 'function_call_output', call_id: 'call_1', output: '20C' },
		]);
		assert.deepEqual(body.tools, [{ type: 'function', name: 'get_weather', description: 'Weather', parameters: { type: 'object' }, strict: true }]);
		assert.deepEqual(body.tool_choice, { type: 'function', name: 'get_weather' });
		assert.equal(body.parallel_tool_calls, false);
		assert.equal(body.max_output_tokens, 16);
		assert.deepEqual(body.reasoning, { effort: 'high' });
		assert.deepEqual(body.text, { format: { type: 'json_schema', name: 'out', schema: { type: 'object' }, strict: true } });
		assert.equal(body.stream, true);
		assert.equal(body.store, false);
	});
});

describe('responsesToChatChunks / collectChatCompletion', () => {
	test('translates streamed text, function_call (with varying item_id), and usage', async () => {
		const chunks: ChatChunk[] = [];
		const stream = responsesToChatChunks(frames(
			{ type: 'response.created', response: { id: 'resp_9' } },
			{ type: 'response.output_item.added', output_index: 0, item: { id: 'a', type: 'reasoning' } },
			{ type: 'response.output_text.delta', output_index: 1, item_id: 'b', delta: 'Hel' },
			{ type: 'response.output_text.delta', output_index: 1, item_id: 'c', delta: 'lo' },
			{ type: 'response.output_item.added', output_index: 2, item: { id: 'd', type: 'function_call', call_id: 'call_1', name: 'Read' } },
			{ type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'e', delta: '{"p":' },
			{ type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'f', delta: '"a"}' },
			{ type: 'response.completed', response: { id: 'resp_9', usage: { input_tokens: 10, output_tokens: 6, input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 } } } },
		), 'gpt-6-astra', true);
		for await (const c of stream) {
			chunks.push(c);
		}
		assert.equal(chunks[0]?.choices[0]?.delta.role, 'assistant');
		assert.equal(chunks[0]?.id, 'chatcmpl_resp_9');
		assert.equal(chunks.at(-2)?.choices[0]?.finish_reason, 'tool_calls');
		assert.deepEqual(chunks.at(-1)?.usage, {
			prompt_tokens: 10, completion_tokens: 6, total_tokens: 16,
			prompt_tokens_details: { cached_tokens: 2 },
			completion_tokens_details: { reasoning_tokens: 3 },
		});

		const folded = await collectChatCompletion((async function* () { yield* chunks; })(), 'gpt-6-astra') as Record<string, any>;
		assert.equal(folded.object, 'chat.completion');
		assert.deepEqual(folded.choices[0].message, {
			role: 'assistant',
			content: 'Hello',
			tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"p":"a"}' } }],
		});
		assert.equal(folded.choices[0].finish_reason, 'tool_calls');
	});

	test('maps incomplete/max_output_tokens to finish_reason=length and surfaces errors', async () => {
		const folded = await collectChatCompletion(responsesToChatChunks(frames(
			{ type: 'response.output_text.delta', output_index: 0, delta: 'cut' },
			{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
		), 'gpt-6-astra', false), 'gpt-6-astra') as Record<string, any>;
		assert.equal(folded.choices[0].finish_reason, 'length');

		await assert.rejects(
			collectChatCompletion(responsesToChatChunks(frames({ type: 'response.failed', response: { error: { message: 'boom' } } }), 'gpt-6-astra', false), 'gpt-6-astra'),
			/boom/,
		);
	});
});

describe('/v1/chat/completions translation on server', () => {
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
						],
					}));
					return;
				}
				if (req.url === '/responses') {
					res.writeHead(200, { 'Content-Type': 'text/event-stream' });
					for (const ev of [
						{ type: 'response.created', response: { id: 'r1' } },
						{ type: 'response.output_text.delta', output_index: 0, delta: 'PONG' },
						{ type: 'response.completed', response: { id: 'r1', usage: { input_tokens: 4, output_tokens: 2 } } },
					]) {
						res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
					}
					res.end();
					return;
				}
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ id: 'direct', choices: [{ index: 0, message: { role: 'assistant', content: 'direct' }, finish_reason: 'stop' }] }));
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

	test('translates Responses-only models (streaming and non-streaming) and passes Chat models through', async () => {
		const nonStream = await fetch(`${proxy.url}/v1/chat/completions`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: 'gpt-6-astra', messages: [{ role: 'user', content: 'hi' }] }),
		});
		assert.equal(nonStream.status, 200);
		const json = await nonStream.json() as { choices: { message: { content: string } }[]; usage: { total_tokens: number } };
		assert.equal(json.choices[0]?.message.content, 'PONG');
		assert.equal(json.usage.total_tokens, 6);
		assert.equal(capi.requests.at(-1)?.path, '/responses');

		const streamRes = await fetch(`${proxy.url}/v1/chat/completions`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: 'gpt-6-astra', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] }),
		});
		assert.equal(streamRes.status, 200);
		assert.equal(streamRes.headers.get('content-type'), 'text/event-stream');
		const dataLines: string[] = [];
		for await (const frame of parseSse(streamRes.body!)) {
			dataLines.push(frame.data);
		}
		assert.equal(dataLines.at(-1), '[DONE]');
		const payloads = dataLines.slice(0, -1).map(line => JSON.parse(line) as ChatChunk);
		assert.equal(payloads.map(c => c.choices[0]?.delta.content ?? '').join(''), 'PONG');
		assert.equal(payloads.at(-1)?.usage?.total_tokens, 6);

		const direct = await fetch(`${proxy.url}/v1/chat/completions`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: 'gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] }),
		});
		assert.equal((await direct.json() as { id: string }).id, 'direct');
		assert.equal(capi.requests.at(-1)?.path, '/chat/completions');
	});
});
