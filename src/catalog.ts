import { upstreamHeaders, type ProxyContext } from './proxy.ts';

export interface CapiModel {
	readonly id: string;
	readonly name?: string;
	readonly vendor?: string;
	readonly version?: string;
	readonly capabilities?: {
		readonly type?: string;
		readonly limits?: { readonly max_context_window_tokens?: number; readonly max_output_tokens?: number };
		readonly supports?: { readonly tool_calls?: boolean; readonly vision?: boolean };
	};
	readonly supported_endpoints?: readonly string[];
}

export type Backend = 'messages' | 'chat' | 'responses';

const CATALOG_TTL_MS = 30 * 60 * 1000;
const cache = new Map<string, { models: CapiModel[]; expiresAt: number }>();

export async function getCatalog(ctx: ProxyContext, signal?: AbortSignal): Promise<CapiModel[]> {
	const key = ctx.session.apiUrl;
	const cached = cache.get(key);
	if (cached && cached.expiresAt > Date.now()) {
		return cached.models;
	}
	const response = await ctx.fetch(`${key}/models`, { headers: upstreamHeaders(ctx), ...(signal ? { signal } : {}) });
	if (!response.ok) {
		throw new Error(`CAPI /models failed: HTTP ${response.status} ${(await response.text().catch(() => '')).slice(0, 200)}`);
	}
	const { data = [] } = await response.json() as { data?: CapiModel[] };
	cache.set(key, { models: data, expiresAt: Date.now() + CATALOG_TTL_MS });
	return data;
}

export function clearCatalogCache(): void {
	cache.clear();
}

// Empty supported_endpoints means legacy /chat/completions; unknown models fall through to /v1/messages.
export function pickBackend(modelId: string, catalog: readonly CapiModel[]): Backend {
	const wanted = normalizeModelId(modelId);
	const model = catalog.find(m => normalizeModelId(m.id) === wanted);
	if (!model) {
		return 'messages';
	}
	if (model.vendor?.toLowerCase() === 'anthropic' || model.id.startsWith('claude')) {
		return 'messages';
	}
	return model.supported_endpoints?.includes('/responses') ? 'responses' : 'chat';
}

// Models that advertise /responses without /chat/completions must be translated when called on /v1/chat/completions.
export function supportsChatCompletions(modelId: string, catalog: readonly CapiModel[]): boolean {
	const wanted = normalizeModelId(modelId);
	const model = catalog.find(m => normalizeModelId(m.id) === wanted);
	if (!model || !model.supported_endpoints?.length) {
		return true;
	}
	return model.supported_endpoints.includes('/chat/completions') || !model.supported_endpoints.includes('/responses');
}

// Pick upstream backend for /v1/responses; unknown models fall through to native /responses so CAPI reports them.
export function pickResponsesBackend(modelId: string, catalog: readonly CapiModel[]): Backend {
	const wanted = normalizeModelId(modelId);
	const model = catalog.find(m => normalizeModelId(m.id) === wanted);
	if (!model || model.supported_endpoints?.includes('/responses')) {
		return 'responses';
	}
	if (!model.supported_endpoints?.length || model.supported_endpoints.includes('/chat/completions')) {
		return 'chat';
	}
	return model.supported_endpoints.includes('/v1/messages') ? 'messages' : 'responses';
}

// claude-sonnet-5-5-20260101 -> claude-sonnet-5.5
export function normalizeModelId(id: string): string {
	return id.toLowerCase().replace(/-\d{8}$/, '').replace(/-(\d+)-(\d+)(?=$|-)/, '-$1.$2');
}
