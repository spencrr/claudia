import { randomUUID } from 'node:crypto';
import { parseSse, type StreamEvent } from './anthropic.ts';
import { getCatalog, pickResponsesBackend, type Backend } from './catalog.ts';
import { chatToEvents } from './openai.ts';
import { inferInitiator, peekModel, postUpstream, relayedHeaders, type ProxyContext, type ProxyRequest, type RouteHandler } from './proxy.ts';

const CODEX_AUTO_REVIEW_MODEL = 'codex-auto-review';
const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_384;

export function remapCodexAutoReview(body: string, state: { lastModel?: string }): { readonly body: string; readonly remappedTo?: string } {
	let parsed: { model?: unknown };
	try {
		parsed = JSON.parse(body) as { model?: unknown };
	} catch {
		return { body };
	}
	if (typeof parsed.model !== 'string' || !parsed.model) {
		return { body };
	}
	if (parsed.model !== CODEX_AUTO_REVIEW_MODEL) {
		state.lastModel = parsed.model;
		return { body };
	}
	if (!state.lastModel) {
		return { body };
	}
	return { body: JSON.stringify({ ...parsed, model: state.lastModel }), remappedTo: state.lastModel };
}

interface ResponseContentPart {
	type?: string;
	text?: string;
	image_url?: string | { url?: string };
}

interface ResponseInputItem {
	type?: string;
	role?: string;
	content?: string | ResponseContentPart[];
	id?: string;
	call_id?: string;
	name?: string;
	arguments?: string;
	input?: string;
	output?: string | ResponseContentPart[];
}

interface ResponseTool {
	type?: string;
	name?: string;
	description?: string;
	parameters?: Record<string, unknown>;
	strict?: boolean;
}

export interface ResponsesRequest {
	model: string;
	instructions?: string;
	input?: string | ResponseInputItem[];
	tools?: ResponseTool[];
	tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; name: string };
	parallel_tool_calls?: boolean;
	max_output_tokens?: number;
	temperature?: number;
	top_p?: number;
	reasoning?: { effort?: string; summary?: string };
	text?: { format?: { type: string; name?: string; description?: string; schema?: Record<string, unknown>; strict?: boolean } };
	stream?: boolean;
	[key: string]: unknown;
}

function flattenResponseContent(content: string | ResponseContentPart[] | undefined): string {
	if (typeof content === 'string') {
		return content;
	}
	return (content ?? [])
		.map(part => typeof part.text === 'string' ? part.text : part.type === 'input_image' || part.type === 'image_url' ? '[image]' : '')
		.filter(Boolean)
		.join('\n');
}

function imageUrlOf(part: ResponseContentPart): string | undefined {
	return typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
}

function responseToolsAsFunctions(tools: readonly ResponseTool[] | undefined): { name: string; description: string; parameters: Record<string, unknown>; strict?: boolean }[] {
	const out: { name: string; description: string; parameters: Record<string, unknown>; strict?: boolean }[] = [];
	for (const tool of tools ?? []) {
		if (tool.type === 'function' && tool.name) {
			out.push({
				name: tool.name,
				description: tool.description ?? '',
				parameters: tool.parameters ?? { type: 'object', properties: {} },
				...(tool.strict !== undefined ? { strict: tool.strict } : {}),
			});
		} else if (tool.type === 'custom' && tool.name) {
			out.push({
				name: tool.name,
				description: tool.description ?? '',
				parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
			});
		}
	}
	return out;
}

export function responsesToChatRequest(req: ResponsesRequest): Record<string, unknown> {
	const messages: { role: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string }[] = [];
	if (req.instructions) {
		messages.push({ role: 'system', content: req.instructions });
	}
	const pushAssistant = (text?: string, toolCall?: unknown) => {
		const prev = messages.at(-1);
		if (prev && prev.role === 'assistant') {
			if (text) {
				prev.content = typeof prev.content === 'string' && prev.content ? `${prev.content}\n${text}` : text;
			}
			if (toolCall) {
				(prev.tool_calls ??= []).push(toolCall);
			}
			return;
		}
		messages.push({
			role: 'assistant',
			content: text || null,
			...(toolCall ? { tool_calls: [toolCall] } : {}),
		});
	};

	const items: ResponseInputItem[] = typeof req.input === 'string'
		? [{ type: 'message', role: 'user', content: req.input }]
		: (req.input ?? []);

	for (const item of items) {
		if (item.type === 'reasoning') {
			continue;
		}
		if (item.type === 'function_call' || item.type === 'custom_tool_call') {
			const args = item.type === 'custom_tool_call' ? JSON.stringify({ input: item.input ?? '' }) : (item.arguments ?? '{}');
			pushAssistant(undefined, { id: item.call_id ?? item.id ?? `call_${randomUUID()}`, type: 'function', function: { name: item.name ?? '', arguments: args } });
			continue;
		}
		if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
			messages.push({ role: 'tool', tool_call_id: item.call_id ?? '', content: flattenResponseContent(item.output) || '(no output)' });
			continue;
		}
		if (item.role === 'system' || item.role === 'developer') {
			const text = flattenResponseContent(item.content);
			if (text) {
				messages.push({ role: 'system', content: text });
			}
			continue;
		}
		if (item.role === 'assistant') {
			const text = flattenResponseContent(item.content);
			if (text) {
				pushAssistant(text);
			}
			continue;
		}
		if (item.role === 'user') {
			if (typeof item.content === 'string') {
				messages.push({ role: 'user', content: item.content });
			} else if (Array.isArray(item.content)) {
				const parts: unknown[] = [];
				for (const part of item.content) {
					if ((part.type === 'input_text' || part.type === 'text') && typeof part.text === 'string') {
						parts.push({ type: 'text', text: part.text });
					} else if (part.type === 'input_image' || part.type === 'image_url') {
						const url = imageUrlOf(part);
						if (url) {
							parts.push({ type: 'image_url', image_url: { url } });
						}
					}
				}
				if (parts.length > 0) {
					const textOnly = parts.every(p => (p as { type: string }).type === 'text');
					messages.push({ role: 'user', content: textOnly ? parts.map(p => (p as { text: string }).text).join('\n') : parts });
				}
			}
		}
	}

	const tools = responseToolsAsFunctions(req.tools).map(fn => ({ type: 'function', function: fn }));
	const toolChoice = typeof req.tool_choice === 'string'
		? req.tool_choice
		: req.tool_choice?.type === 'function'
			? { type: 'function', function: { name: req.tool_choice.name } }
			: undefined;

	const fmt = req.text?.format;
	const responseFormat = fmt?.type === 'json_object'
		? { type: 'json_object' }
		: fmt?.type === 'json_schema' && fmt.name
			? { type: 'json_schema', json_schema: { name: fmt.name, ...(fmt.description ? { description: fmt.description } : {}), ...(fmt.schema ? { schema: fmt.schema } : {}), ...(fmt.strict !== undefined ? { strict: fmt.strict } : {}) } }
			: undefined;

	return {
		model: req.model,
		messages,
		...(tools.length > 0 ? { tools } : {}),
		...(toolChoice !== undefined && tools.length > 0 ? { tool_choice: toolChoice } : {}),
		...(typeof req.parallel_tool_calls === 'boolean' && tools.length > 0 ? { parallel_tool_calls: req.parallel_tool_calls } : {}),
		...(typeof req.max_output_tokens === 'number' ? { max_tokens: req.max_output_tokens } : {}),
		...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
		...(req.top_p !== undefined ? { top_p: req.top_p } : {}),
		...(responseFormat ? { response_format: responseFormat } : {}),
		stream: true,
		stream_options: { include_usage: true },
	};
}

export function responsesToMessagesRequest(req: ResponsesRequest): Record<string, unknown> {
	const systemParts: string[] = req.instructions ? [req.instructions] : [];
	const messages: { role: 'user' | 'assistant'; content: unknown[] }[] = [];
	const push = (role: 'user' | 'assistant', block: unknown) => {
		const prev = messages.at(-1);
		if (prev && prev.role === role) {
			prev.content.push(block);
		} else {
			messages.push({ role, content: [block] });
		}
	};

	const items: ResponseInputItem[] = typeof req.input === 'string'
		? [{ type: 'message', role: 'user', content: req.input }]
		: (req.input ?? []);

	for (const item of items) {
		if (item.type === 'reasoning') {
			continue;
		}
		if (item.type === 'function_call' || item.type === 'custom_tool_call') {
			let inputObj: Record<string, unknown> = {};
			if (item.type === 'custom_tool_call') {
				inputObj = { input: item.input ?? '' };
			} else if (item.arguments) {
				try {
					const parsed: unknown = JSON.parse(item.arguments);
					inputObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : { value: parsed };
				} catch {
					inputObj = { _raw: item.arguments };
				}
			}
			push('assistant', { type: 'tool_use', id: item.call_id ?? item.id ?? `call_${randomUUID()}`, name: item.name ?? '', input: inputObj });
			continue;
		}
		if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
			push('user', { type: 'tool_result', tool_use_id: item.call_id ?? '', content: flattenResponseContent(item.output) || '(no output)' });
			continue;
		}
		if (item.role === 'system' || item.role === 'developer') {
			const text = flattenResponseContent(item.content);
			if (text) {
				systemParts.push(text);
			}
			continue;
		}
		if (item.role === 'assistant') {
			const text = flattenResponseContent(item.content);
			if (text) {
				push('assistant', { type: 'text', text });
			}
			continue;
		}
		if (item.role === 'user') {
			if (typeof item.content === 'string') {
				push('user', { type: 'text', text: item.content });
			} else if (Array.isArray(item.content)) {
				for (const part of item.content) {
					if ((part.type === 'input_text' || part.type === 'text') && typeof part.text === 'string') {
						push('user', { type: 'text', text: part.text });
					} else if (part.type === 'input_image' || part.type === 'image_url') {
						const url = imageUrlOf(part);
						if (!url) {
							continue;
						}
						const dataMatch = /^data:([^;]+);base64,(.+)$/.exec(url);
						push('user', dataMatch
							? { type: 'image', source: { type: 'base64', media_type: dataMatch[1], data: dataMatch[2] } }
							: { type: 'image', source: { type: 'url', url } });
					}
				}
			}
		}
	}

	const tools = responseToolsAsFunctions(req.tools).map(fn => ({ name: fn.name, description: fn.description, input_schema: fn.parameters }));
	const toolChoice = req.tool_choice === 'required'
		? { type: 'any' }
		: req.tool_choice === 'auto' || req.tool_choice === 'none'
			? { type: req.tool_choice }
			: req.tool_choice?.type === 'function'
				? { type: 'tool', name: req.tool_choice.name }
				: undefined;

	return {
		model: req.model,
		max_tokens: req.max_output_tokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
		...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
		messages,
		...(tools.length > 0 ? { tools } : {}),
		...(toolChoice && tools.length > 0 ? { tool_choice: { ...toolChoice, ...(req.parallel_tool_calls === false && toolChoice.type !== 'none' ? { disable_parallel_tool_use: true } : {}) } } : {}),
		...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
		...(req.top_p !== undefined ? { top_p: req.top_p } : {}),
		stream: true,
	};
}

export interface ResponsesSseEvent {
	readonly type: string;
	readonly sequence_number: number;
	readonly [key: string]: unknown;
}

export interface ResponsesStreamOptions {
	// Anthropic's input_tokens excludes cached tokens; Responses counts cached tokens inside input_tokens.
	readonly addCacheToInputTokens?: boolean;
	readonly customToolNames?: ReadonlySet<string>;
}

// Translates normalized Anthropic StreamEvents (from either /chat/completions or /v1/messages) into Responses API SSE.
export async function* streamEventsToResponses(events: AsyncIterable<StreamEvent>, model: string, options: ResponsesStreamOptions = {}): AsyncGenerator<ResponsesSseEvent> {
	const { addCacheToInputTokens = false, customToolNames } = options;
	let responseId = `resp_${randomUUID().replace(/-/g, '')}`;
	const createdAt = Math.floor(Date.now() / 1000);
	let sequence = 0;
	let started = false;
	let sawEnd = false;
	let nextOutputIndex = 0;
	const active = new Map<number, { outputIndex: number; itemId: string; kind: 'text'; text: string } | { outputIndex: number; itemId: string; kind: 'tool' | 'custom'; callId: string; name: string; args: string }>();
	const completedOutput: Record<string, unknown>[] = [];
	let inputTokens = 0;
	let outputTokens = 0;
	let cachedTokens = 0;
	let cacheCreationTokens = 0;
	let stopReason: string | null = null;

	const emit = (type: string, data: Record<string, unknown>): ResponsesSseEvent => ({ type, sequence_number: sequence++, ...data });
	const baseResponse = (status: string, extra: Record<string, unknown> = {}) => ({
		id: responseId,
		object: 'response',
		created_at: createdAt,
		status,
		model,
		output: [],
		...extra,
	});
	const ensureStarted = function* (): Generator<ResponsesSseEvent> {
		if (!started) {
			started = true;
			yield emit('response.created', { response: baseResponse('in_progress') });
			yield emit('response.in_progress', { response: baseResponse('in_progress') });
		}
	};
	const closeBlock = function* (blockIndex: number): Generator<ResponsesSseEvent> {
		const block = active.get(blockIndex);
		if (!block) {
			return;
		}
		active.delete(blockIndex);
		if (block.kind === 'text') {
			const part = { type: 'output_text', text: block.text, annotations: [] };
			const item = { id: block.itemId, type: 'message', role: 'assistant', status: 'completed', content: [part] };
			completedOutput.push(item);
			yield emit('response.output_text.done', { output_index: block.outputIndex, item_id: block.itemId, content_index: 0, text: block.text });
			yield emit('response.content_part.done', { output_index: block.outputIndex, item_id: block.itemId, content_index: 0, part });
			yield emit('response.output_item.done', { output_index: block.outputIndex, item });
		} else if (block.kind === 'custom') {
			let rawInput = block.args;
			try {
				const parsed = JSON.parse(block.args) as { input?: unknown };
				if (typeof parsed.input === 'string') {
					rawInput = parsed.input;
				}
			} catch { /* keep raw text */ }
			const item = { id: block.itemId, type: 'custom_tool_call', call_id: block.callId, name: block.name, input: rawInput, status: 'completed' };
			completedOutput.push(item);
			yield emit('response.custom_tool_call_input.done', { output_index: block.outputIndex, item_id: block.itemId, input: rawInput });
			yield emit('response.output_item.done', { output_index: block.outputIndex, item });
		} else {
			const args = block.args || '{}';
			const item = { id: block.itemId, type: 'function_call', call_id: block.callId, name: block.name, arguments: args, status: 'completed' };
			completedOutput.push(item);
			yield emit('response.function_call_arguments.done', { output_index: block.outputIndex, item_id: block.itemId, arguments: args });
			yield emit('response.output_item.done', { output_index: block.outputIndex, item });
		}
	};

	for await (const event of events) {
		switch (event.type) {
			case 'message_start':
				if (!started && event.message.id) {
					responseId = `resp_${event.message.id.replace(/^msg_/, '')}`;
				}
				inputTokens = event.message.usage.input_tokens ?? inputTokens;
				cachedTokens = event.message.usage.cache_read_input_tokens ?? cachedTokens;
				cacheCreationTokens = event.message.usage.cache_creation_input_tokens ?? cacheCreationTokens;
				yield* ensureStarted();
				break;
			case 'content_block_start': {
				yield* ensureStarted();
				if (event.content_block.type === 'text') {
					const outputIndex = nextOutputIndex++;
					const itemId = `msg_${randomUUID().replace(/-/g, '')}`;
					const initialText = String((event.content_block as { text?: unknown }).text ?? '');
					active.set(event.index, { outputIndex, itemId, kind: 'text', text: initialText });
					yield emit('response.output_item.added', { output_index: outputIndex, item: { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
					yield emit('response.content_part.added', { output_index: outputIndex, item_id: itemId, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
					if (initialText) {
						yield emit('response.output_text.delta', { output_index: outputIndex, item_id: itemId, content_index: 0, delta: initialText });
					}
				} else if (event.content_block.type === 'tool_use') {
					const tool = event.content_block as { id?: string; name?: string };
					const outputIndex = nextOutputIndex++;
					const name = tool.name ?? '';
					const isCustom = customToolNames?.has(name) === true;
					const itemId = `${isCustom ? 'ctc' : 'fc'}_${randomUUID().replace(/-/g, '')}`;
					const callId = tool.id || `call_${randomUUID()}`;
					active.set(event.index, { outputIndex, itemId, kind: isCustom ? 'custom' : 'tool', callId, name, args: '' });
					yield emit('response.output_item.added', {
						output_index: outputIndex,
						item: isCustom
							? { id: itemId, type: 'custom_tool_call', call_id: callId, name, input: '', status: 'in_progress' }
							: { id: itemId, type: 'function_call', call_id: callId, name, arguments: '', status: 'in_progress' },
					});
				}
				break;
			}
			case 'content_block_delta': {
				const block = active.get(event.index);
				if (!block) {
					break;
				}
				if (block.kind === 'text' && event.delta.type === 'text_delta' && event.delta.text) {
					block.text += event.delta.text;
					yield emit('response.output_text.delta', { output_index: block.outputIndex, item_id: block.itemId, content_index: 0, delta: event.delta.text });
				} else if (block.kind === 'tool' && event.delta.type === 'input_json_delta' && event.delta.partial_json) {
					block.args += event.delta.partial_json;
					yield emit('response.function_call_arguments.delta', { output_index: block.outputIndex, item_id: block.itemId, delta: event.delta.partial_json });
				} else if (block.kind === 'custom' && event.delta.type === 'input_json_delta' && event.delta.partial_json) {
					block.args += event.delta.partial_json;
				}
				break;
			}
			case 'content_block_stop':
				yield* closeBlock(event.index);
				break;
			case 'message_delta':
				sawEnd = true;
				stopReason = event.delta.stop_reason;
				if (event.usage.input_tokens) {
					inputTokens = event.usage.input_tokens;
				}
				if (event.usage.output_tokens) {
					outputTokens = event.usage.output_tokens;
				}
				if (event.usage.cache_read_input_tokens !== undefined) {
					cachedTokens = event.usage.cache_read_input_tokens;
				}
				if (event.usage.cache_creation_input_tokens !== undefined) {
					cacheCreationTokens = event.usage.cache_creation_input_tokens;
				}
				break;
			case 'message_stop':
				sawEnd = true;
				break;
			case 'error':
				yield* ensureStarted();
				yield emit('response.failed', { response: baseResponse('failed', { error: { code: event.error.type, message: event.error.message } }) });
				yield emit('error', { code: event.error.type, message: event.error.message });
				return;
			default:
				break;
		}
	}

	yield* ensureStarted();
	for (const blockIndex of [...active.keys()]) {
		yield* closeBlock(blockIndex);
	}
	const totalInput = addCacheToInputTokens ? inputTokens + cachedTokens + cacheCreationTokens : inputTokens;
	const usage = {
		input_tokens: totalInput,
		input_tokens_details: { cached_tokens: cachedTokens },
		output_tokens: outputTokens,
		output_tokens_details: { reasoning_tokens: 0 },
		total_tokens: totalInput + outputTokens,
	};
	const truncated = !sawEnd;
	const incomplete = stopReason === 'max_tokens' || truncated;
	yield emit(incomplete ? 'response.incomplete' : 'response.completed', {
		response: baseResponse(incomplete ? 'incomplete' : 'completed', {
			output: completedOutput,
			usage,
			...(incomplete ? { incomplete_details: { reason: truncated ? 'stream_truncated' : 'max_output_tokens' } } : {}),
		}),
	});
}

export async function collectResponseObject(events: AsyncIterable<ResponsesSseEvent>): Promise<Record<string, unknown>> {
	let final: Record<string, unknown> | undefined;
	for await (const event of events) {
		if (event.type === 'response.completed' || event.type === 'response.incomplete') {
			final = event.response as Record<string, unknown>;
		} else if (event.type === 'response.failed') {
			const err = (event.response as { error?: { message?: string } } | undefined)?.error;
			throw new Error(err?.message ?? 'response failed');
		} else if (event.type === 'error') {
			throw new Error(String(event.message ?? 'unknown error'));
		}
	}
	return final ?? { id: `resp_${randomUUID().replace(/-/g, '')}`, object: 'response', status: 'completed', output: [] };
}

async function* nativeMessagesToEvents(frames: AsyncIterable<{ data: string }>): AsyncGenerator<StreamEvent> {
	for await (const frame of frames) {
		try {
			yield JSON.parse(frame.data) as StreamEvent;
		} catch {
			continue;
		}
	}
}

function responsesSseResponse(events: AsyncIterable<ResponsesSseEvent>): Response {
	const encoder = new TextEncoder();
	const body = ReadableStream.from((async function* () {
		try {
			for await (const event of events) {
				yield encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			}
		} catch (err) {
			const errorEvent = { type: 'error', message: err instanceof Error ? err.message : String(err) };
			yield encoder.encode(`event: error\ndata: ${JSON.stringify(errorEvent)}\n\n`);
		}
	})());
	return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
}

async function resolveResponsesBackend(ctx: ProxyContext, model: string, signal: AbortSignal): Promise<Backend> {
	try {
		return pickResponsesBackend(model, await getCatalog(ctx, signal));
	} catch (err) {
		ctx.log.warn(`[${ctx.requestId}] catalog unavailable (${err instanceof Error ? err.message : String(err)}); passing through /responses`);
		return 'responses';
	}
}

export function createResponsesHandler(): RouteHandler {
	const state: { lastModel?: string } = {};
	return async (request: ProxyRequest, ctx: ProxyContext) => {
		const raw = await request.body();
		const { body, remappedTo } = remapCodexAutoReview(raw, state);
		if (remappedTo) {
			ctx.log.info(`[${ctx.requestId}] remapped ${CODEX_AUTO_REVIEW_MODEL} -> ${remappedTo}`);
		}

		let parsed: Partial<ResponsesRequest> | null = null;
		try {
			const value: unknown = JSON.parse(body);
			if (value && typeof value === 'object' && !Array.isArray(value)) {
				parsed = value as Partial<ResponsesRequest>;
			}
		} catch { /* fall through to passthrough */ }

		const backend = parsed && typeof parsed.model === 'string'
			? await resolveResponsesBackend(ctx, parsed.model, request.signal)
			: 'responses';

		if (backend === 'responses' || !parsed || typeof parsed.model !== 'string') {
			ctx.log.debug(`[${ctx.requestId}] -> POST /responses model=${peekModel(body) ?? '?'}`);
			return postUpstream(ctx, '/responses', body, relayedHeaders(request.headers), request.signal);
		}

		const req = parsed as ResponsesRequest;
		const initiator = inferInitiator(req);
		const [upstreamPath, upstreamBody, toEvents] = backend === 'chat'
			? ['/chat/completions', responsesToChatRequest(req), chatToEvents] as const
			: ['/v1/messages', responsesToMessagesRequest(req), nativeMessagesToEvents] as const;

		ctx.log.debug(`[${ctx.requestId}] -> POST ${upstreamPath} model=${req.model} from=/responses`);
		const response = await postUpstream(ctx, upstreamPath, JSON.stringify(upstreamBody), initiator ? { 'X-Initiator': initiator } : {}, request.signal);
		if (!response.ok || !response.body) {
			return response;
		}
		const customToolNames = new Set((req.tools ?? []).filter(t => t.type === 'custom' && t.name).map(t => t.name!));
		const events = streamEventsToResponses(toEvents(parseSse(response.body), req.model), req.model, {
			addCacheToInputTokens: backend === 'messages',
			...(customToolNames.size > 0 ? { customToolNames } : {}),
		});
		return req.stream ? responsesSseResponse(events) : Response.json(await collectResponseObject(events));
	};
}
