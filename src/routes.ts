import { getCatalog, type CapiModel } from './catalog.ts';
import { createChatCompletionsHandler } from './chat.ts';
import { countTokens, createMessagesHandler } from './messages.ts';
import type { ProxyContext, ProxyRequest, Route } from './proxy.ts';
import { createResponsesHandler } from './responses.ts';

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
