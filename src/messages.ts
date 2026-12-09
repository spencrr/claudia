import {
	anthropicError,
	collectMessage,
	formatSse,
	isServerTool,
	messageToEvents,
	parseSse,
	type ContentBlock,
	type CustomTool,
	type Message,
	type MessagesRequest,
	type ServerTool,
	type StreamEvent,
	type ToolResultBlock,
	type ToolUseBlock,
	type Usage,
} from './anthropic.ts';
import { getCatalog, pickBackend, type Backend } from './catalog.ts';
import { chatToEvents, responsesToEvents, toChatRequest, toResponsesRequest } from './openai.ts';
import { inferInitiator, passthrough, postUpstream, relayedHeaders, type ProxyContext, type ProxyRequest, type RouteHandler } from './proxy.ts';
import { createWebTools, type WebTools } from './webtools.ts';

class UpstreamError extends Error {
	readonly status: number;
	constructor(status: number, body: string) {
		super(extractMessage(body) ?? `upstream HTTP ${status}`);
		this.status = status;
	}
}

function extractMessage(body: string): string | undefined {
	try {
		const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
		return typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message;
	} catch {
		return body.trim() || undefined;
	}
}

interface Call {
	readonly req: MessagesRequest;
	readonly ctx: ProxyContext;
	readonly headers: Record<string, string>;
	readonly signal: AbortSignal;
}

async function run(backend: Backend, call: Call): Promise<AsyncIterable<StreamEvent>> {
	const { req, ctx, signal } = call;
	const [path, body, translate] = backend === 'chat'
		? ['/chat/completions', toChatRequest(req), chatToEvents] as const
		: backend === 'responses'
			? ['/responses', toResponsesRequest(req), responsesToEvents] as const
			: ['/v1/messages', { ...req, stream: true }, nativeToEvents] as const;
	ctx.log.debug(`[${ctx.requestId}] -> POST ${path} model=${req.model} backend=${backend}`);
	// Infer initiator from the original Anthropic request so tool_result + trailing reminder text stays 'agent' after translation.
	const initiator = inferInitiator(req);
	const headers = {
		...(backend === 'messages' ? call.headers : {}),
		...(initiator ? { 'X-Initiator': initiator } : {}),
	};
	const response = await postUpstream(ctx, path, JSON.stringify(body), headers, signal);
	if (!response.ok || !response.body) {
		throw new UpstreamError(response.status, await response.text().catch(() => ''));
	}
	return translate(parseSse(response.body), req.model);
}

async function* nativeToEvents(frames: AsyncIterable<{ data: string }>): AsyncGenerator<StreamEvent> {
	for await (const frame of frames) {
		try {
			yield JSON.parse(frame.data) as StreamEvent;
		} catch {
			continue;
		}
	}
}

async function resolveBackend(ctx: ProxyContext, model: string, signal: AbortSignal): Promise<Backend> {
	try {
		return pickBackend(model, await getCatalog(ctx, signal));
	} catch (err) {
		ctx.log.warn(`[${ctx.requestId}] catalog unavailable (${err instanceof Error ? err.message : String(err)}); assuming Anthropic`);
		return 'messages';
	}
}

const HOSTED_TOOL_PREFIXES = ['web_search', 'web_fetch'] as const;
type HostedKind = (typeof HOSTED_TOOL_PREFIXES)[number];
const DEFAULT_MAX_USES = 5;
const MAX_TOOL_ROUNDS = 10; // hard cap on model round-trips per request

function hostedKind(tool: ServerTool): HostedKind | undefined {
	return HOSTED_TOOL_PREFIXES.find(prefix => tool.type.startsWith(prefix));
}

interface HostedPolicy {
	readonly kind: HostedKind;
	readonly maxUses: number;
	readonly allowedDomains: string[] | undefined;
	readonly blockedDomains: string[] | undefined;
}

const stringList = (value: unknown): string[] | undefined =>
	Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0) : undefined;

function hostedPolicy(tool: ServerTool, kind: HostedKind): HostedPolicy {
	const maxUses = tool.max_uses;
	return {
		kind,
		// Guard against non-integer max_uses producing NaN and bypassing the limit.
		maxUses: Number.isInteger(maxUses) && (maxUses as number) >= 0 ? (maxUses as number) : DEFAULT_MAX_USES,
		allowedDomains: stringList(tool.allowed_domains),
		blockedDomains: stringList(tool.blocked_domains),
	};
}

const hostMatches = (hostname: string, domain: string) => hostname === domain.toLowerCase() || hostname.endsWith(`.${domain.toLowerCase()}`);

function domainPermitted(url: string, policy: HostedPolicy): boolean {
	let hostname: string;
	try {
		hostname = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	if (policy.allowedDomains?.length && !policy.allowedDomains.some(d => hostMatches(hostname, d))) {
		return false;
	}
	return !policy.blockedDomains?.some(d => hostMatches(hostname, d));
}

// Model may narrow tool-definition domain filters, never widen them.
function effectiveSearchOptions(policy: HostedPolicy, input: Record<string, unknown>): { allowedDomains: string[] | undefined; blockedDomains: string[] | undefined } {
	const modelAllowed = stringList(input.allowed_domains) ?? [];
	const modelBlocked = stringList(input.blocked_domains) ?? [];
	let allowedDomains: string[] | undefined = modelAllowed.length > 0 ? modelAllowed : undefined;
	if (policy.allowedDomains?.length) {
		const narrowed = modelAllowed.filter(d => policy.allowedDomains!.some(p => hostMatches(d.toLowerCase(), p)));
		allowedDomains = narrowed.length > 0 ? narrowed : policy.allowedDomains;
	}
	const blockedDomains = [...(policy.blockedDomains ?? []), ...modelBlocked];
	return { allowedDomains, blockedDomains: blockedDomains.length > 0 ? blockedDomains : undefined };
}

function asCustomTool(tool: ServerTool, kind: HostedKind): CustomTool {
	return kind === 'web_search'
		? {
			name: tool.name,
			description: 'Search the web. Returns result titles, URLs and snippets.',
			input_schema: {
				type: 'object',
				properties: {
					query: { type: 'string', description: 'Search query' },
					allowed_domains: { type: 'array', items: { type: 'string' }, description: 'Only include results from these domains' },
					blocked_domains: { type: 'array', items: { type: 'string' }, description: 'Exclude results from these domains' },
				},
				required: ['query'],
			},
		}
		: {
			name: tool.name,
			description: 'Fetch a public web page and return its text content.',
			input_schema: { type: 'object', properties: { url: { type: 'string', description: 'Absolute http(s) URL' } }, required: ['url'] },
		};
}

interface ToolOutcome { blocks: ContentBlock[]; text: string }

function refused(kind: HostedKind, call: ToolUseBlock, errorCode: string, text: string): ToolOutcome {
	return {
		blocks: [
			{ type: 'server_tool_use', id: call.id, name: call.name, input: call.input },
			{ type: `${kind}_tool_result`, tool_use_id: call.id, content: { type: `${kind}_tool_result_error`, error_code: errorCode } },
		],
		text,
	};
}

async function execute(policy: HostedPolicy, call: ToolUseBlock, tools: WebTools, signal: AbortSignal): Promise<ToolOutcome> {
	const { kind } = policy;
	const use: ContentBlock = { type: 'server_tool_use', id: call.id, name: call.name, input: call.input };
	try {
		if (kind === 'web_search') {
			const query = String(call.input.query ?? '');
			const results = await tools.search(query, effectiveSearchOptions(policy, call.input), signal);
			return {
				blocks: [use, {
					type: 'web_search_tool_result',
					tool_use_id: call.id,
					content: results.map(r => ({ type: 'web_search_result', title: r.title, url: r.url, encrypted_content: '', page_age: r.pageAge })),
				}],
				text: results.length === 0
					? `No results for "${query}".`
					: results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.pageAge ? ` (updated ${r.pageAge})` : ''}\n   ${r.snippet}`).join('\n\n'),
			};
		}
		const url = String(call.input.url ?? '');
		if (!domainPermitted(url, policy)) {
			return refused(kind, call, 'url_not_allowed', `web_fetch refused: ${url} is not in allowed domains`);
		}
		const page = await tools.fetchPage(url, signal);
		return {
			blocks: [use, {
				type: 'web_fetch_tool_result',
				tool_use_id: call.id,
				content: {
					type: 'web_fetch_result',
					url,
					retrieved_at: new Date().toISOString(),
					content: { type: 'document', title: page.title, source: { type: 'text', media_type: 'text/plain', data: page.text } },
				},
			}],
			text: page.title ? `# ${page.title}\n\n${page.text}` : page.text,
		};
	} catch (err) {
		return refused(kind, call, 'unavailable', `${kind} failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

async function runWithHostedTools(backend: Backend, call: Call, hosted: ServerTool[], tools: WebTools): Promise<Message> {
	const policies = new Map(hosted.map(tool => [tool.name, hostedPolicy(tool, hostedKind(tool)!)] as const));
	const remaining = new Map([...policies].map(([name, policy]) => [name, policy.maxUses]));
	const localTools = hosted.map(tool => asCustomTool(tool, policies.get(tool.name)!.kind));
	let working: MessagesRequest = { ...call.req, stream: false, tools: [...(call.req.tools ?? []).filter(tool => !isServerTool(tool)), ...localTools] };
	const executed: ContentBlock[] = [];
	const usage: Usage = { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } };

	for (let round = 0; ; round++) {
		const message = await collectMessage(await run(backend, { ...call, req: working }), call.req.model);
		usage.input_tokens += message.usage.input_tokens;
		usage.output_tokens += message.usage.output_tokens;
		const calls = message.content.filter((block): block is ToolUseBlock => block.type === 'tool_use' && policies.has((block as ToolUseBlock).name));
		if (calls.length === 0 || round >= MAX_TOOL_ROUNDS) {
			return {
				...message,
				content: [...executed, ...message.content.filter(block => !calls.includes(block as ToolUseBlock))],
				usage,
			};
		}
		const results: ToolResultBlock[] = [];
		for (const toolCall of calls) {
			const policy = policies.get(toolCall.name)!;
			const left = remaining.get(toolCall.name)!;
			let outcome: ToolOutcome;
			if (left <= 0) {
				outcome = refused(policy.kind, toolCall, 'max_uses_exceeded', `${toolCall.name} refused: max_uses exceeded`);
			} else {
				remaining.set(toolCall.name, left - 1);
				call.ctx.log.info(`[${call.ctx.requestId}] ${policy.kind} ${JSON.stringify(toolCall.input)}`);
				outcome = await execute(policy, toolCall, tools, call.signal);
				usage.server_tool_use![policy.kind === 'web_search' ? 'web_search_requests' : 'web_fetch_requests']! += 1;
			}
			executed.push(...outcome.blocks);
			results.push({ type: 'tool_result', tool_use_id: toolCall.id, content: outcome.text });
		}
		const clientCalls = message.content.filter(block => block.type === 'tool_use' && !policies.has((block as ToolUseBlock).name));
		if (clientCalls.length > 0) {
			// Return early when a round also calls a client tool; looping without its tool_result would 400 upstream.
			return { ...message, content: [...executed, ...message.content.filter(block => !calls.includes(block as ToolUseBlock))], usage };
		}
		working = { ...working, messages: [...working.messages, { role: 'assistant', content: message.content }, { role: 'user', content: results }] };
	}
}

export interface MessagesOptions {
	readonly webTools?: WebTools;
}

export function createMessagesHandler({ webTools }: MessagesOptions = {}): RouteHandler {
	return async (request, ctx) => {
		const parsed = await parseRequest(request);
		if (parsed instanceof Response) {
			return parsed;
		}
		const backend = await resolveBackend(ctx, parsed.model, request.signal);
		const hosted = (parsed.tools ?? []).filter((tool): tool is ServerTool => isServerTool(tool) && hostedKind(tool) !== undefined);
		if (backend === 'messages' && hosted.length === 0) {
			return passthrough('/v1/messages')(request, ctx);
		}

		const call: Call = { req: parsed, ctx, headers: relayedHeaders(request.headers), signal: request.signal };
		try {
			if (hosted.length > 0) {
				const tools = webTools ?? createWebTools({ apiUrl: ctx.session.apiUrl, token: ctx.session.token, fetch: ctx.fetch });
				const message = await runWithHostedTools(backend, call, hosted, tools);
				return parsed.stream ? sseResponse(messageToEvents(message)) : Response.json(message);
			}
			if (parsed.stream) {
				return sseResponse(await run(backend, call));
			}
			return Response.json(await collectMessage(await run(backend, call), parsed.model));
		} catch (err) {
			if (err instanceof UpstreamError) {
				return anthropicError(err.status, err.message);
			}
			throw err;
		}
	};
}

export const countTokens: RouteHandler = async (request, ctx) => {
	const parsed = await parseRequest(request);
	if (parsed instanceof Response) {
		return parsed;
	}
	if (await resolveBackend(ctx, parsed.model, request.signal) === 'messages') {
		return passthrough('/v1/messages/count_tokens')(request, ctx);
	}
	const size = JSON.stringify({ system: parsed.system, messages: parsed.messages, tools: parsed.tools }).length;
	return Response.json({ input_tokens: Math.ceil(size / 4) });
};

async function parseRequest(request: ProxyRequest): Promise<MessagesRequest | Response> {
	let body: unknown;
	try {
		body = JSON.parse(await request.body());
	} catch {
		return anthropicError(400, 'Request body is not valid JSON');
	}
	const req = body as Partial<MessagesRequest> | null;
	if (!req || typeof req !== 'object' || typeof req.model !== 'string' || !Array.isArray(req.messages)) {
		return anthropicError(400, 'Request must include "model" and "messages"');
	}
	return req as MessagesRequest;
}

function sseResponse(events: Iterable<StreamEvent> | AsyncIterable<StreamEvent>): Response {
	const encoder = new TextEncoder();
	const body = ReadableStream.from((async function* () {
		try {
			for await (const event of events) {
				yield encoder.encode(formatSse(event));
			}
		} catch (err) {
			yield encoder.encode(formatSse({ type: 'error', error: { type: 'api_error', message: err instanceof Error ? err.message : String(err) } }));
		}
	})());
	return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
}
