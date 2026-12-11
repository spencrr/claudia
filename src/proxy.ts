import type { Config } from './config.ts';
import type { UpstreamSession } from './github.ts';
import type { Logger } from './log.ts';

export const VERSION = '0.4.0';

export interface ProxyRequest {
	readonly method: string;
	readonly path: string;
	readonly headers: Headers;
	readonly body: () => Promise<string>;
	readonly signal: AbortSignal;
}

export interface ProxyContext {
	readonly config: Config;
	readonly session: UpstreamSession;
	readonly log: Logger;
	readonly requestId: string;
	readonly fetch: typeof globalThis.fetch;
}

export type RouteHandler = (request: ProxyRequest, ctx: ProxyContext) => Promise<Response>;

export interface Route {
	readonly method: 'GET' | 'POST';
	readonly path: string;
	readonly handler: RouteHandler;
}

export function upstreamHeaders(ctx: ProxyContext): Record<string, string> {
	const headers: Record<string, string> = {
		'Authorization': `Bearer ${ctx.session.token}`,
		'User-Agent': `claudia/${VERSION}`,
		'X-Request-Id': ctx.requestId,
		'X-GitHub-Api-Version': '2026-08-01',
		'OpenAI-Intent': 'conversation',
	};
	if (ctx.config.integrationId) {
		headers['Copilot-Integration-Id'] = ctx.config.integrationId;
	}
	return headers;
}

export function postUpstream(ctx: ProxyContext, path: string, body: string, extraHeaders: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
	const inferred = path.endsWith('/count_tokens') ? {} : inferenceHeaders(body);
	return ctx.fetch(`${ctx.session.apiUrl}${path}`, {
		method: 'POST',
		headers: { ...upstreamHeaders(ctx), 'Content-Type': 'application/json', ...inferred, ...extraHeaders },
		body,
		...(signal ? { signal } : {}),
	});
}

// Mirrors VS Code Copilot's wire headers: mark tool/agent follow-ups and vision payloads.
export function inferenceHeaders(body: string | Record<string, unknown>): Record<string, string> {
	let parsed: unknown = body;
	if (typeof body === 'string') {
		try {
			parsed = JSON.parse(body);
		} catch {
			return {};
		}
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return {};
	}
	const obj = parsed as Record<string, unknown>;
	const out: Record<string, string> = {};
	const initiator = inferInitiator(obj);
	if (initiator) {
		out['X-Initiator'] = initiator;
	}
	if (hasVisionContent(obj)) {
		out['Copilot-Vision-Request'] = 'true';
	}
	return out;
}

export function inferInitiator(body: Record<string, unknown>): 'user' | 'agent' | undefined {
	if ('input' in body) {
		if (typeof body.input === 'string') {
			return 'user';
		}
		if (!Array.isArray(body.input) || body.input.length === 0) {
			return 'user';
		}
		const last = body.input.at(-1);
		if (typeof last === 'string') {
			return 'user';
		}
		if (last && typeof last === 'object') {
			const item = last as { type?: unknown; role?: unknown };
			return item.role === 'user' && (item.type === undefined || item.type === 'message') ? 'user' : 'agent';
		}
		return 'agent';
	}
	if (Array.isArray(body.messages)) {
		const last = body.messages.at(-1);
		if (!last || typeof last !== 'object') {
			return 'user';
		}
		const msg = last as { role?: unknown; content?: unknown };
		if (msg.role !== 'user') {
			return 'agent';
		}
		if (Array.isArray(msg.content) && msg.content.some(block => block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result')) {
			return 'agent';
		}
		return 'user';
	}
	return undefined;
}

export function hasVisionContent(body: Record<string, unknown>): boolean {
	const checkParts = (parts: unknown): boolean => {
		if (!Array.isArray(parts)) {
			return false;
		}
		for (const part of parts) {
			if (!part || typeof part !== 'object') {
				continue;
			}
			const block = part as { type?: unknown; content?: unknown };
			if (block.type === 'image' || block.type === 'image_url' || block.type === 'input_image') {
				return true;
			}
			if (block.type === 'tool_result' && checkParts(block.content)) {
				return true;
			}
		}
		return false;
	};
	if (Array.isArray(body.messages)) {
		return body.messages.some(m => m && typeof m === 'object' && checkParts((m as { content?: unknown }).content));
	}
	if (Array.isArray(body.input)) {
		return body.input.some(item => {
			if (!item || typeof item !== 'object') {
				return false;
			}
			const entry = item as { type?: unknown; content?: unknown; output?: unknown };
			return entry.type === 'input_image' || checkParts(entry.content) || checkParts(entry.output);
		});
	}
	return false;
}

export const RELAYED_REQUEST_HEADERS = ['anthropic-version', 'anthropic-beta'];

export function relayedHeaders(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of RELAYED_REQUEST_HEADERS) {
		const value = headers.get(name);
		if (value) {
			out[name] = value;
		}
	}
	return out;
}

export function passthrough(upstreamPath: string): RouteHandler {
	return async (request, ctx) => {
		const body = await request.body();
		ctx.log.debug(`[${ctx.requestId}] -> POST ${upstreamPath} model=${peekModel(body) ?? '?'}`);
		return postUpstream(ctx, upstreamPath, body, relayedHeaders(request.headers), request.signal);
	};
}

export function peekModel(body: string): string | undefined {
	try {
		const model = (JSON.parse(body) as { model?: unknown }).model;
		return typeof model === 'string' ? model : undefined;
	} catch {
		return undefined;
	}
}
