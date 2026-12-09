import { getCatalog, type CapiModel } from './catalog.ts';
import { createChatCompletionsHandler } from './chat.ts';
import { countTokens, createMessagesHandler } from './messages.ts';
import { peekModel, postUpstream, relayedHeaders, type ProxyContext, type ProxyRequest, type Route, type RouteHandler } from './proxy.ts';

const CODEX_AUTO_REVIEW_MODEL = 'codex-auto-review';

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

export function createResponsesHandler(): RouteHandler {
	const state: { lastModel?: string } = {};
	return async (request, ctx) => {
		const raw = await request.body();
		const { body, remappedTo } = remapCodexAutoReview(raw, state);
		if (remappedTo) {
			ctx.log.info(`[${ctx.requestId}] remapped ${CODEX_AUTO_REVIEW_MODEL} -> ${remappedTo}`);
		}
		ctx.log.debug(`[${ctx.requestId}] -> POST /responses model=${peekModel(body) ?? '?'}`);
		return postUpstream(ctx, '/responses', body, relayedHeaders(request.headers), request.signal);
	};
}

export const routes: readonly Route[] = [
	{ method: 'GET', path: '/models', handler: listModels },
	{ method: 'POST', path: '/chat/completions', handler: createChatCompletionsHandler() },
	{ method: 'POST', path: '/responses', handler: createResponsesHandler() },
	{ method: 'POST', path: '/messages', handler: createMessagesHandler() },
	{ method: 'POST', path: '/messages/count_tokens', handler: countTokens },
];

export async function listModels(request: ProxyRequest, ctx: ProxyContext): Promise<Response> {
	return Response.json(toOpenAIModelList(await getCatalog(ctx, request.signal)));
}

export interface OpenAIModel {
	readonly id: string;
	readonly object: 'model';
	readonly created: number;
	readonly owned_by: string;
	readonly supported_endpoints: readonly string[];
	readonly context_window?: number;
	readonly max_output_tokens?: number;
	readonly tool_calls?: boolean;
	readonly vision?: boolean;
}

export function toOpenAIModelList(models: readonly CapiModel[]): { object: 'list'; data: OpenAIModel[] } {
	const data = models
		.filter(m => m.capabilities?.type === 'chat')
		.map((m): OpenAIModel => ({
			id: m.id,
			object: 'model',
			created: 0,
			owned_by: (m.vendor ?? 'unknown').toLowerCase().replace(/\s+/g, '-'),
			supported_endpoints: m.supported_endpoints ?? [],
			...(m.capabilities?.limits?.max_context_window_tokens ? { context_window: m.capabilities.limits.max_context_window_tokens } : {}),
			...(m.capabilities?.limits?.max_output_tokens ? { max_output_tokens: m.capabilities.limits.max_output_tokens } : {}),
			...(typeof m.capabilities?.supports?.tool_calls === 'boolean' ? { tool_calls: m.capabilities.supports.tool_calls } : {}),
			...(typeof m.capabilities?.supports?.vision === 'boolean' ? { vision: m.capabilities.supports.vision } : {}),
		}))
		.sort((a, b) => a.id.localeCompare(b.id));
	return { object: 'list', data };
}
