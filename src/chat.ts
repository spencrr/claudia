import { randomUUID } from 'node:crypto';
import { parseSse, type SseFrame } from './anthropic.ts';
import { getCatalog, supportsChatCompletions } from './catalog.ts';
import { inferInitiator, passthrough, postUpstream, type ProxyContext, type ProxyRequest, type RouteHandler } from './proxy.ts';

// Responses API minimum is 16.
const MIN_RESPONSES_OUTPUT_TOKENS = 16;

interface ChatPart {
	type?: string;
	text?: string;
	image_url?: string | { url?: string };
}

interface ChatToolCall {
	id?: string;
	type?: string;
	function?: { name?: string; arguments?: string };
}

interface ChatMessage {
	role: string;
	content?: string | ChatPart[] | null;
	tool_calls?: ChatToolCall[];
	tool_call_id?: string;
}

interface ChatTool {
	type?: string;
	function?: { name: string; description?: string; parameters?: Record<string, unknown>; strict?: boolean };
}

export interface ChatCompletionsRequest {
	model: string;
	messages: ChatMessage[];
	tools?: ChatTool[];
	tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };
	parallel_tool_calls?: boolean;
	max_tokens?: number;
	max_completion_tokens?: number;
	temperature?: number;
	top_p?: number;
	reasoning_effort?: string;
	response_format?: {
		type: string;
		json_schema?: { name: string; description?: string; schema?: Record<string, unknown>; strict?: boolean };
	};
	stream?: boolean;
	stream_options?: { include_usage?: boolean };
	[key: string]: unknown;
}

function flattenText(content: string | ChatPart[] | null | undefined): string {
	if (typeof content === 'string') {
		return content;
	}
	return (content ?? [])
		.map(part => part.type === 'text' ? String(part.text ?? '') : part.type === 'image_url' ? '[image]' : '')
		.filter(Boolean)
		.join('\n');
}

export function chatToResponsesRequest(req: ChatCompletionsRequest): Record<string, unknown> {
	const systemParts: string[] = [];
	const input: unknown[] = [];

	for (const message of req.messages) {
		if (message.role === 'system') {
			const text = flattenText(message.content);
			if (text) {
				systemParts.push(text);
			}
			continue;
		}
		if (message.role === 'developer') {
			const text = flattenText(message.content);
			if (text) {
				input.push({ role: 'developer', content: text });
			}
			continue;
		}
		if (message.role === 'tool') {
			input.push({ type: 'function_call_output', call_id: message.tool_call_id ?? '', output: flattenText(message.content) || '(no output)' });
			continue;
		}
		if (message.role === 'assistant') {
			const text = flattenText(message.content);
			if (text) {
				input.push({ role: 'assistant', content: [{ type: 'output_text', text }] });
			}
			for (const call of message.tool_calls ?? []) {
				input.push({
					type: 'function_call',
					call_id: call.id ?? `call_${randomUUID()}`,
					name: call.function?.name ?? '',
					arguments: call.function?.arguments ?? '{}',
				});
			}
			continue;
		}
		if (typeof message.content === 'string') {
			input.push({ role: 'user', content: message.content });
		} else if (Array.isArray(message.content)) {
			const parts: unknown[] = [];
			for (const part of message.content) {
				if (part.type === 'text' && typeof part.text === 'string') {
					parts.push({ type: 'input_text', text: part.text });
				} else if (part.type === 'image_url') {
					const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
					if (url) {
						parts.push({ type: 'input_image', image_url: url });
					}
				}
			}
			if (parts.length > 0) {
				input.push({ role: 'user', content: parts });
			}
		}
	}

	const tools = (req.tools ?? [])
		.filter(tool => tool.type === 'function' && tool.function?.name)
		.map(tool => ({
			type: 'function',
			name: tool.function!.name,
			description: tool.function!.description ?? '',
			parameters: tool.function!.parameters ?? { type: 'object', properties: {} },
			...(tool.function!.strict !== undefined ? { strict: tool.function!.strict } : {}),
		}));

	const toolChoice = typeof req.tool_choice === 'string'
		? req.tool_choice
		: req.tool_choice?.type === 'function'
			? { type: 'function', name: req.tool_choice.function.name }
			: undefined;

	const textFormat = req.response_format?.type === 'json_object'
		? { format: { type: 'json_object' } }
		: req.response_format?.type === 'text'
			? { format: { type: 'text' } }
			: req.response_format?.type === 'json_schema' && req.response_format.json_schema
				? {
					format: {
						type: 'json_schema',
						name: req.response_format.json_schema.name,
						...(req.response_format.json_schema.description ? { description: req.response_format.json_schema.description } : {}),
						...(req.response_format.json_schema.schema ? { schema: req.response_format.json_schema.schema } : {}),
						...(req.response_format.json_schema.strict !== undefined ? { strict: req.response_format.json_schema.strict } : {}),
					},
				}
				: undefined;

	const maxLimit = req.max_completion_tokens ?? req.max_tokens;
	return {
		model: req.model,
		...(systemParts.length > 0 ? { instructions: systemParts.join('\n') } : {}),
		input,
		...(tools.length > 0 ? { tools } : {}),
		...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
		...(typeof req.parallel_tool_calls === 'boolean' ? { parallel_tool_calls: req.parallel_tool_calls } : {}),
		...(typeof maxLimit === 'number' ? { max_output_tokens: Math.max(maxLimit, MIN_RESPONSES_OUTPUT_TOKENS) } : {}),
		...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
		...(req.top_p !== undefined ? { top_p: req.top_p } : {}),
		...(req.reasoning_effort ? { reasoning: { effort: req.reasoning_effort } } : {}),
		...(textFormat ? { text: textFormat } : {}),
		stream: true,
		store: false,
	};
}

interface ResponsesEvent {
	type: string;
	// CAPI re-encrypts item_id on every event; only output_index is stable.
	output_index?: number;
	delta?: string;
	item?: { id?: string; type?: string; call_id?: string; name?: string };
	response?: {
		id?: string;
		incomplete_details?: { reason?: string };
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			input_tokens_details?: { cached_tokens?: number };
			output_tokens_details?: { reasoning_tokens?: number };
		};
		error?: { message?: string };
	};
	error?: { message?: string };
	message?: string;
}

export interface ChatUsage {
	prompt_tokens: number;
	completion_tokens: number;
	total_tokens: number;
	prompt_tokens_details?: { cached_tokens: number };
	completion_tokens_details?: { reasoning_tokens: number };
}

export interface ChatChunk {
	id: string;
	object: 'chat.completion.chunk';
	created: number;
	model: string;
	choices: {
		index: number;
		delta: {
			role?: 'assistant';
			content?: string;
			tool_calls?: { index: number; id?: string; type?: 'function'; function: { name?: string; arguments: string } }[];
		};
		finish_reason: 'stop' | 'tool_calls' | 'length' | null;
	}[];
	usage?: ChatUsage;
}

function toChatUsage(raw: NonNullable<ResponsesEvent['response']>['usage']): ChatUsage | undefined {
	if (!raw) {
		return undefined;
	}
	const prompt = raw.input_tokens ?? 0;
	const completion = raw.output_tokens ?? 0;
	return {
		prompt_tokens: prompt,
		completion_tokens: completion,
		total_tokens: prompt + completion,
		...(raw.input_tokens_details?.cached_tokens !== undefined ? { prompt_tokens_details: { cached_tokens: raw.input_tokens_details.cached_tokens } } : {}),
		...(raw.output_tokens_details?.reasoning_tokens !== undefined ? { completion_tokens_details: { reasoning_tokens: raw.output_tokens_details.reasoning_tokens } } : {}),
	};
}

export async function* responsesToChatChunks(frames: AsyncIterable<SseFrame>, model: string, includeUsage: boolean): AsyncGenerator<ChatChunk> {
	let id = `chatcmpl_${randomUUID().replace(/-/g, '')}`;
	const created = Math.floor(Date.now() / 1000);
	let roleSent = false;
	let nextToolIndex = 0;
	const toolByOutputIndex = new Map<number, number>();
	let finishReason: 'stop' | 'tool_calls' | 'length' = 'stop';
	let usage: ChatUsage | undefined;

	const takeRole = (): { role?: 'assistant' } => {
		if (roleSent) {
			return {};
		}
		roleSent = true;
		return { role: 'assistant' };
	};
	const chunk = (delta: ChatChunk['choices'][number]['delta'], finish: ChatChunk['choices'][number]['finish_reason'] = null): ChatChunk => ({
		id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }],
	});

	for await (const frame of frames) {
		let event: ResponsesEvent;
		try {
			event = JSON.parse(frame.data) as ResponsesEvent;
		} catch {
			continue;
		}
		const key = event.output_index ?? -1;
		switch (event.type) {
			case 'response.created':
				if (event.response?.id) {
					id = `chatcmpl_${event.response.id}`;
				}
				break;
			case 'response.output_item.added':
				if (event.item?.type === 'function_call') {
					const index = nextToolIndex++;
					toolByOutputIndex.set(key, index);
					yield chunk({
						...takeRole(),
						tool_calls: [{ index, id: event.item.call_id ?? event.item.id ?? `call_${randomUUID()}`, type: 'function', function: { name: event.item.name ?? '', arguments: '' } }],
					});
				}
				break;
			case 'response.output_text.delta':
				if (event.delta) {
					yield chunk({ ...takeRole(), content: event.delta });
				}
				break;
			case 'response.function_call_arguments.delta': {
				const index = toolByOutputIndex.get(key);
				if (index !== undefined && event.delta) {
					yield chunk({ tool_calls: [{ index, function: { arguments: event.delta } }] });
				}
				break;
			}
			case 'response.completed':
			case 'response.incomplete':
				usage = toChatUsage(event.response?.usage) ?? usage;
				if (event.type === 'response.incomplete' && event.response?.incomplete_details?.reason === 'max_output_tokens') {
					finishReason = 'length';
				}
				break;
			case 'response.failed':
				throw new Error(event.response?.error?.message ?? 'response failed');
			case 'error':
				throw new Error(event.error?.message ?? event.message ?? 'unknown error');
			default:
				break;
		}
	}

	if (finishReason === 'stop' && nextToolIndex > 0) {
		finishReason = 'tool_calls';
	}
	if (!roleSent) {
		yield chunk({ role: 'assistant', content: '' });
	}
	yield chunk({}, finishReason);
	if (includeUsage && usage) {
		yield { id, object: 'chat.completion.chunk', created, model, choices: [], usage };
	}
}

export async function collectChatCompletion(chunks: AsyncIterable<ChatChunk>, model: string): Promise<Record<string, unknown>> {
	let id = `chatcmpl_${randomUUID().replace(/-/g, '')}`;
	let created = Math.floor(Date.now() / 1000);
	let content = '';
	const toolCalls: { id: string; type: 'function'; function: { name: string; arguments: string } }[] = [];
	let finishReason: 'stop' | 'tool_calls' | 'length' = 'stop';
	let usage: ChatUsage | undefined;

	for await (const chunk of chunks) {
		id = chunk.id;
		created = chunk.created;
		if (chunk.usage) {
			usage = chunk.usage;
		}
		const choice = chunk.choices[0];
		if (!choice) {
			continue;
		}
		if (choice.delta.content) {
			content += choice.delta.content;
		}
		for (const call of choice.delta.tool_calls ?? []) {
			const existing = toolCalls[call.index] ??= { id: call.id ?? `call_${randomUUID()}`, type: 'function', function: { name: '', arguments: '' } };
			if (call.id) {
				existing.id = call.id;
			}
			if (call.function.name) {
				existing.function.name += call.function.name;
			}
			if (call.function.arguments) {
				existing.function.arguments += call.function.arguments;
			}
		}
		if (choice.finish_reason) {
			finishReason = choice.finish_reason;
		}
	}

	return {
		id,
		object: 'chat.completion',
		created,
		model,
		choices: [{
			index: 0,
			message: {
				role: 'assistant',
				content: content || (toolCalls.length > 0 ? null : ''),
				...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
			},
			finish_reason: finishReason,
		}],
		...(usage ? { usage } : {}),
	};
}

function chatSseResponse(chunks: AsyncIterable<ChatChunk>): Response {
	const encoder = new TextEncoder();
	const body = ReadableStream.from((async function* () {
		try {
			for await (const chunk of chunks) {
				yield encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);
			}
			yield encoder.encode('data: [DONE]\n\n');
		} catch (err) {
			yield encoder.encode(`data: ${JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err), type: 'api_error', code: null } })}\n\n`);
		}
	})());
	return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
}

async function needsResponses(ctx: ProxyContext, model: string, signal: AbortSignal): Promise<boolean> {
	try {
		return !supportsChatCompletions(model, await getCatalog(ctx, signal));
	} catch (err) {
		ctx.log.warn(`[${ctx.requestId}] catalog unavailable (${err instanceof Error ? err.message : String(err)}); passing through /chat/completions`);
		return false;
	}
}

export function createChatCompletionsHandler(): RouteHandler {
	const fallback = passthrough('/chat/completions');
	return async (request: ProxyRequest, ctx: ProxyContext) => {
		let parsed: Partial<ChatCompletionsRequest> | null = null;
		try {
			const value: unknown = JSON.parse(await request.body());
			if (value && typeof value === 'object' && !Array.isArray(value)) {
				parsed = value as Partial<ChatCompletionsRequest>;
			}
		} catch {
			return fallback(request, ctx);
		}
		if (!parsed || typeof parsed.model !== 'string' || !(await needsResponses(ctx, parsed.model, request.signal))) {
			return fallback(request, ctx);
		}
		if (!Array.isArray(parsed.messages)) {
			return Response.json({ error: { message: 'Request must include "messages"', type: 'invalid_request_error', code: null } }, { status: 400 });
		}

		const req = parsed as ChatCompletionsRequest;
		const initiator = inferInitiator(req);
		const upstreamBody = chatToResponsesRequest(req);
		ctx.log.debug(`[${ctx.requestId}] -> POST /responses model=${req.model} from=/chat/completions`);
		const response = await postUpstream(ctx, '/responses', JSON.stringify(upstreamBody), initiator ? { 'X-Initiator': initiator } : {}, request.signal);
		if (!response.ok || !response.body) {
			return response;
		}
		const chunks = responsesToChatChunks(parseSse(response.body), req.model, !req.stream || req.stream_options?.include_usage === true);
		return req.stream ? chatSseResponse(chunks) : Response.json(await collectChatCompletion(chunks, req.model));
	};
}
