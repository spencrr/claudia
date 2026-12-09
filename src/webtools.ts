import { lookup } from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { VERSION } from './proxy.ts';

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
	pageAge: string | null;
}
export interface SearchOptions { allowedDomains?: string[] | undefined; blockedDomains?: string[] | undefined }
export interface FetchedPage { title: string | null; text: string }

export interface WebTools {
	search(query: string, options: SearchOptions, signal?: AbortSignal): Promise<SearchResult[]>;
	fetchPage(url: string, signal?: AbortSignal): Promise<FetchedPage>;
}

export type PinnedRequest = (url: URL, address: string, headers: Record<string, string>, signal: AbortSignal) => Promise<Response>;

export interface WebToolsDeps {
	readonly apiUrl: string;
	readonly token: string;
	readonly fetch?: typeof globalThis.fetch;
	readonly resolve?: (hostname: string) => Promise<string[]>;
	readonly request?: PinnedRequest;
}

const MAX_SNIPPET_CHARS = 1_500;
const MAX_TITLE_CHARS = 300;
const MAX_PAGE_CHARS = 100_000;
const MAX_PAGE_BYTES = 1_000_000;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 30_000;
const USER_AGENT = `claudia/${VERSION}`;

export function createWebTools(deps: WebToolsDeps): WebTools {
	const fetchFn = deps.fetch ?? globalThis.fetch;
	const resolve = deps.resolve ?? defaultResolve;
	const request = deps.request ?? pinnedRequest;
	return {
		search: (query, options, signal) => githubWebSearch(deps.apiUrl, deps.token, fetchFn, query, options, signal),
		fetchPage: (url, signal) => fetchPublicPage(request, resolve, url, signal),
	};
}

interface McpEnvelope {
	readonly error?: { readonly code?: number; readonly message?: string };
	readonly result?: {
		readonly isError?: boolean;
		readonly content?: readonly { readonly type: string; readonly text?: string }[];
	};
}

interface GitHubSearchPayload {
	readonly search_result_groups?: readonly {
		readonly search_result_type?: string;
		readonly items?: readonly { readonly title?: string; readonly url?: string; readonly snippets?: readonly string[]; readonly last_updated_date?: string }[];
	}[];
	readonly error_message?: string;
	readonly no_results_message?: string;
}

async function githubWebSearch(apiUrl: string, token: string, fetchFn: typeof globalThis.fetch, query: string, options: SearchOptions, signal?: AbortSignal): Promise<SearchResult[]> {
	const response = await fetchFn(`${apiUrl}/mcp`, {
		method: 'POST',
		headers: {
			'Authorization': `Bearer ${token}`,
			'Content-Type': 'application/json',
			'Accept': 'application/json, text/event-stream',
			'User-Agent': USER_AGENT,
			'X-MCP-Tools': 'web_search',
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_search', arguments: { query: withDomainOperators(query, options) } } }),
		...(signal ? { signal } : {}),
	});
	if (!response.ok) {
		throw new Error(`GitHub web search returned HTTP ${response.status}`);
	}
	return filterByDomain(parseGitHubSearch(await response.text()), options);
}

export function withDomainOperators(query: string, { allowedDomains, blockedDomains }: SearchOptions): string {
	const parts = [query.trim()];
	if (allowedDomains?.length) {
		parts.push(allowedDomains.length === 1 ? `site:${allowedDomains[0]}` : `(${allowedDomains.map(d => `site:${d}`).join(' OR ')})`);
	}
	for (const domain of blockedDomains ?? []) {
		parts.push(`-site:${domain}`);
	}
	return parts.join(' ');
}

export function parseGitHubSearch(raw: string): SearchResult[] {
	const json = raw.trimStart().startsWith('{') ? raw : /^data: (.*)$/m.exec(raw)?.[1];
	if (!json) {
		throw new Error('GitHub web search returned an unreadable response');
	}
	const envelope = JSON.parse(json) as McpEnvelope;
	if (envelope.error) {
		throw new Error(`GitHub web search error: ${envelope.error.message ?? JSON.stringify(envelope.error)}`);
	}
	const text = envelope.result?.content?.find(part => part.type === 'text')?.text ?? '';
	if (envelope.result?.isError) {
		throw new Error(`GitHub web search error: ${text || 'unknown error'}`);
	}
	let payload: GitHubSearchPayload;
	try {
		payload = JSON.parse(text) as GitHubSearchPayload;
	} catch {
		throw new Error(`GitHub web search returned non-JSON results: ${text.slice(0, 200)}`);
	}
	if (payload.error_message) {
		throw new Error(`GitHub web search error: ${payload.error_message}`);
	}
	const results: SearchResult[] = [];
	for (const group of payload.search_result_groups ?? []) {
		for (const item of group.items ?? []) {
			if (!item.url) {
				continue;
			}
			results.push({
				title: clean(item.title ?? '').trim().slice(0, MAX_TITLE_CHARS) || item.url,
				url: clean(item.url),
				snippet: clean((item.snippets ?? []).join(' ')).replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET_CHARS),
				pageAge: item.last_updated_date ?? null,
			});
		}
	}
	return results;
}

function filterByDomain(results: SearchResult[], { allowedDomains, blockedDomains }: SearchOptions): SearchResult[] {
	const host = (url: string) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
	const matches = (h: string, domain: string) => h === domain.toLowerCase() || h.endsWith(`.${domain.toLowerCase()}`);
	return results.filter(r => {
		const h = host(r.url);
		if (allowedDomains?.length && !allowedDomains.some(d => matches(h, d))) {
			return false;
		}
		return !blockedDomains?.some(d => matches(h, d));
	});
}

async function fetchPublicPage(request: PinnedRequest, resolve: (hostname: string) => Promise<string[]>, url: string, signal?: AbortSignal): Promise<FetchedPage> {
	const combined = AbortSignal.any([AbortSignal.timeout(FETCH_TIMEOUT_MS), ...(signal ? [signal] : [])]);
	let target = new URL(url);
	// Follow redirects manually and pin each hop to the vetted IP to block SSRF and DNS rebinding.
	for (let hop = 0; ; hop++) {
		const address = await assertPublicUrl(target, resolve, combined);
		const response = await request(target, address, { 'User-Agent': USER_AGENT, 'Accept': 'text/html, text/plain;q=0.9, */*;q=0.5' }, combined);
		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get('location');
			await response.body?.cancel().catch(() => undefined);
			if (!location || hop >= MAX_REDIRECTS) {
				throw new Error(`fetch failed: ${location ? 'too many redirects' : `HTTP ${response.status} without Location`}`);
			}
			target = new URL(location, target);
			continue;
		}
		if (!response.ok) {
			throw new Error(`fetch returned HTTP ${response.status}`);
		}
		const body = await readBounded(response, MAX_PAGE_BYTES);
		const isHtml = (response.headers.get('content-type') ?? '').includes('html') || /^\s*<(!doctype|html)/i.test(body);
		return isHtml ? htmlToText(body) : { title: null, text: clean(body).slice(0, MAX_PAGE_CHARS) };
	}
}

async function assertPublicUrl(target: URL, resolve: (hostname: string) => Promise<string[]>, signal: AbortSignal): Promise<string> {
	if (!/^https?:$/.test(target.protocol)) {
		throw new Error(`refusing ${target}: only http(s) URLs allowed`);
	}
	if (target.username || target.password) {
		throw new Error(`refusing ${target.hostname}: credentials in URL not allowed`);
	}
	const hostname = target.hostname.replace(/^\[|\]$/g, '');
	if (hostname === 'localhost' || hostname.endsWith('.localhost') || (!isIP(hostname) && !hostname.includes('.'))) {
		throw new Error(`refusing ${target.hostname}: not a public host`);
	}
	const addresses = isIP(hostname) ? [hostname] : await abortable(resolve(hostname), signal);
	if (addresses.length === 0) {
		throw new Error(`refusing ${target.hostname}: hostname does not resolve`);
	}
	for (const address of addresses) {
		if (!isPublicAddress(address)) {
			throw new Error(`refusing ${target.hostname}: resolves to private address`);
		}
	}
	return addresses[0]!;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
	});
}

async function defaultResolve(hostname: string): Promise<string[]> {
	const records = await lookup(hostname, { all: true });
	return records.map(record => record.address);
}

// Connects directly to the vetted IP while preserving url's Host header and TLS SNI.
const pinnedRequest: PinnedRequest = (url, address, headers, signal) => new Promise<Response>((resolve, reject) => {
	const family = isIP(address) === 6 ? 6 : 4;
	const client = url.protocol === 'https:' ? https : http;
	const req = client.request(url, {
		headers,
		signal,
		lookup: (_hostname, _options, callback) => callback(null, [{ address, family }]),
	}, res => {
		const responseHeaders = new Headers();
		for (const [name, value] of Object.entries(res.headers)) {
			if (typeof value === 'string') {
				responseHeaders.set(name, value);
			}
		}
		const status = res.statusCode ?? 0;
		// Response requires status in 200..599.
		resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: status >= 200 && status <= 599 ? status : 599, headers: responseHeaders }));
	});
	req.on('error', reject);
	req.end();
});

// BlockList normalizes IPv4-mapped IPv6 (e.g. ::ffff:7f00:1) against IPv4 subnets.
const NON_PUBLIC = new BlockList();
for (const [address, prefix] of [
	['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
	['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3],
] as const) {
	NON_PUBLIC.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
	['::', 96],
	['64:ff9b::', 96],
	['2002::', 16],
	['fc00::', 7],
	['fe80::', 10],
	['fec0::', 10],
	['ff00::', 8],
] as const) {
	NON_PUBLIC.addSubnet(address, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
	const kind = isIP(address);
	return kind !== 0 && !NON_PUBLIC.check(address, kind === 6 ? 'ipv6' : 'ipv4');
}

async function readBounded(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) {
		return '';
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	let received = 0;
	try {
		while (received < maxBytes) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			const slice = value.subarray(0, maxBytes - received);
			received += slice.byteLength;
			text += decoder.decode(slice, { stream: true });
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return text + decoder.decode();
}

export function htmlToText(html: string): FetchedPage {
	const title = clean(decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')).replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS) || null;
	const text = clean(decodeEntities(
		html
			// Match to closing tag or EOF so unclosed openers stay linear.
			.replace(/<(script|style|noscript|svg|head)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
			.replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|article|blockquote|pre)>/gi, '\n')
			.replace(/<[^>]+>/g, ' '),
	))
		// Two single-class passes avoid backtracking on long whitespace runs.
		.replace(/[^\S\n]+/g, ' ')
		.replace(/ ?\n[\n ]*/g, '\n')
		.trim()
		.slice(0, MAX_PAGE_CHARS);
	return { title, text };
}

export function clean(value: string): string {
	// eslint-disable-next-line no-control-regex
	return value.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '');
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(value: string): string {
	return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
		if (entity[0] === '#') {
			const code = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
			// Skip surrogates and out-of-range values that make fromCodePoint throw.
			return Number.isFinite(code) && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : match;
		}
		return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
	});
}
