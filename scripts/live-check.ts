// Live smoke check against real CAPI (~10 requests, uses your Copilot token).
import type { AddressInfo } from 'node:net';
import { collectMessage, parseSse, textOf, type Message, type StreamEvent, type ToolUseBlock } from '../src/anthropic.ts';
import { loadConfig } from '../src/config.ts';
import { createUpstreamResolver } from '../src/github.ts';
import { createLogger } from '../src/log.ts';
import { createServer } from '../src/server.ts';
import { createWebTools } from '../src/webtools.ts';

const config = loadConfig();
const log = createLogger('warn');
const upstream = createUpstreamResolver(config, log);
const server = createServer({ config, upstream, log });
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const headers = { 'content-type': 'application/json', ...(config.apiKey ? { 'x-api-key': config.apiKey } : {}) };

let failures = 0;
async function check(name: string, run: () => Promise<string>): Promise<void> {
	const started = Date.now();
	try {
		console.log(`ok   ${name}: ${await run()} (${Date.now() - started}ms)`);
	} catch (err) {
		failures++;
		console.log(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)} (${Date.now() - started}ms)`);
	}
}

async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
	for await (const frame of parseSse(body)) {
		if (frame.data !== '[DONE]') { // CAPI ends Anthropic streams with [DONE]
			yield JSON.parse(frame.data) as StreamEvent;
		}
	}
}

// Thinking models draw from max_tokens first; 1024 leaves room for visible output.
async function messages(body: Record<string, unknown>): Promise<Message> {
	const response = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ stream: true, max_tokens: 1024, ...body }) });
	if (!response.ok || !response.body) {
		throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
	}
	return collectMessage(events(response.body), String(body.model));
}

const { login, plan, apiUrl } = await upstream.get();
console.log(`Copilot session: login=${login} plan=${plan} api=${apiUrl}\n`);

const { data: models } = await (await fetch(`${base}/v1/models`, { headers })).json() as { data: { id: string; supported_endpoints?: string[] }[] };
const picks = {
	messages: models.find(m => m.id.startsWith('claude-'))?.id,
	responses: models.find(m => !m.id.startsWith('claude-') && m.supported_endpoints?.includes('/responses') && !m.supported_endpoints?.includes('/chat/completions'))?.id,
	chat: models.find(m => !m.id.startsWith('claude-') && !m.supported_endpoints?.includes('/responses'))?.id,
};
console.log(`catalog: ${models.length} models; using ${JSON.stringify(picks)}\n`);

const echoTool = { name: 'echo', description: 'Echo one word back.', input_schema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } };

for (const [backend, model] of Object.entries(picks)) {
	if (!model) {
		failures++;
		console.log(`FAIL ${backend}: no model in catalog`);
		continue;
	}
	await check(`${backend} / ${model} / streamed text`, async () => {
		const message = await messages({ model, messages: [{ role: 'user', content: 'Reply with exactly: PONG' }] });
		const text = textOf(message.content).trim();
		if (!/PONG/i.test(text) || !message.stop_reason || !message.usage.output_tokens) {
			throw new Error(`got ${JSON.stringify(text)} stop_reason=${message.stop_reason} usage=${JSON.stringify(message.usage)}`);
		}
		return `"${text}" stop_reason=${message.stop_reason} output_tokens=${message.usage.output_tokens}`;
	});
	await check(`${backend} / ${model} / forced tool call`, async () => {
		const message = await messages({ model, tools: [echoTool], tool_choice: { type: 'tool', name: 'echo' }, messages: [{ role: 'user', content: 'Echo the word mango.' }] });
		const call = message.content.find((block): block is ToolUseBlock => block.type === 'tool_use');
		if (!call || message.stop_reason !== 'tool_use') {
			throw new Error(`no tool_use block; content=${JSON.stringify(message.content).slice(0, 300)} stop_reason=${message.stop_reason}`);
		}
		return `${call.name}(${JSON.stringify(call.input)})`;
	});
}

if (picks.responses) {
	await check(`responses / ${picks.responses} / max_tokens=1 probe`, async () => {
		const message = await messages({ model: picks.responses, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
		return `stop_reason=${message.stop_reason}`;
	});
	await check(`chat->responses / ${picks.responses} / streamed text`, async () => {
		const response = await fetch(`${base}/v1/chat/completions`, {
			method: 'POST', headers,
			body: JSON.stringify({ model: picks.responses, stream: true, stream_options: { include_usage: true }, max_completion_tokens: 1024, messages: [{ role: 'user', content: 'Reply with exactly: PONG' }] }),
		});
		if (!response.ok || !response.body) {
			throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
		}
		let text = '';
		let finish = '';
		let totalTokens = 0;
		for await (const frame of parseSse(response.body)) {
			if (frame.data === '[DONE]') {
				break;
			}
			const chunk = JSON.parse(frame.data) as { choices?: { delta?: { content?: string }; finish_reason?: string | null }[]; usage?: { total_tokens?: number } };
			text += chunk.choices?.[0]?.delta?.content ?? '';
			if (chunk.choices?.[0]?.finish_reason) {
				finish = chunk.choices[0].finish_reason;
			}
			if (chunk.usage?.total_tokens) {
				totalTokens = chunk.usage.total_tokens;
			}
		}
		if (!/PONG/i.test(text.trim()) || !finish || !totalTokens) {
			throw new Error(`got ${JSON.stringify(text)} finish=${finish} total_tokens=${totalTokens}`);
		}
		return `"${text.trim()}" finish=${finish} total_tokens=${totalTokens}`;
	});
}

if (picks.messages) {
	await check(`responses->chat / ${picks.messages} / streamed text`, async () => {
		const response = await fetch(`${base}/v1/responses`, {
			method: 'POST', headers,
			body: JSON.stringify({ model: picks.messages, stream: true, max_output_tokens: 1024, input: 'Reply with exactly: PONG' }),
		});
		if (!response.ok || !response.body) {
			throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
		}
		let text = '';
		let status = '';
		let totalTokens = 0;
		for await (const frame of parseSse(response.body)) {
			const ev = JSON.parse(frame.data) as { type?: string; delta?: string; response?: { status?: string; usage?: { total_tokens?: number } } };
			if (ev.type === 'response.output_text.delta' && ev.delta) {
				text += ev.delta;
			} else if (ev.type === 'response.completed') {
				status = ev.response?.status ?? '';
				totalTokens = ev.response?.usage?.total_tokens ?? 0;
			}
		}
		if (!/PONG/i.test(text.trim()) || status !== 'completed' || !totalTokens) {
			throw new Error(`got ${JSON.stringify(text)} status=${status} total_tokens=${totalTokens}`);
		}
		return `"${text.trim()}" status=${status} total_tokens=${totalTokens}`;
	});
}

await check('GitHub MCP web_search', async () => {
	const session = await upstream.get();
	const results = await createWebTools({ apiUrl: session.apiUrl, token: session.token }).search('Node.js release schedule', {}, AbortSignal.timeout(30_000));
	if (results.length === 0) {
		throw new Error('no results');
	}
	return `${results.length} results, first ${results[0]!.url}`;
});

server.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
