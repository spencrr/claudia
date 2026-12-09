import { LOG_LEVELS, type LogLevel } from './log.ts';

export interface Config {
	readonly host: string;
	readonly port: number;
	readonly apiKey: string | undefined;
	readonly githubToken: string | undefined;
	readonly githubUser: string | undefined;
	readonly githubApiUrl: string;
	readonly capiUrl: string | undefined;
	readonly integrationId: string | undefined;
	readonly logLevel: LogLevel;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const config: Config = {
		host: env.CLAUDIA_HOST || '127.0.0.1',
		port: parsePort(env.CLAUDIA_PORT || '4242'),
		apiKey: env.CLAUDIA_API_KEY || undefined,
		githubToken: env.GITHUB_TOKEN || undefined,
		githubUser: env.CLAUDIA_GITHUB_USER || undefined,
		githubApiUrl: tokenDestination('CLAUDIA_GITHUB_API_URL', env.CLAUDIA_GITHUB_API_URL || 'https://api.github.com'),
		capiUrl: env.CLAUDIA_CAPI_URL ? tokenDestination('CLAUDIA_CAPI_URL', env.CLAUDIA_CAPI_URL) : undefined,
		integrationId: parseIntegrationId(env.CLAUDIA_INTEGRATION_ID),
		logLevel: parseLogLevel(env.CLAUDIA_LOG_LEVEL || 'info'),
	};
	if (!isLoopback(config.host) && !config.apiKey) {
		throw new Error(`CLAUDIA_HOST=${config.host} is non-loopback; set CLAUDIA_API_KEY`);
	}
	return config;
}

export function isLoopback(host: string): boolean {
	const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
	return bare === 'localhost' || bare === '::1' || /^127(?:\.\d{1,3}){3}$/.test(bare);
}

function parsePort(value: string): number {
	const port = Number(value);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`CLAUDIA_PORT must be 1..65535, got "${value}"`);
	}
	return port;
}

function parseLogLevel(value: string): LogLevel {
	if (!(LOG_LEVELS as readonly string[]).includes(value)) {
		throw new Error(`CLAUDIA_LOG_LEVEL must be one of ${LOG_LEVELS.join('|')}, got "${value}"`);
	}
	return value as LogLevel;
}

// CAPI gates part of the model catalog on Copilot-Integration-Id; 'none' omits it.
function parseIntegrationId(value: string | undefined): string | undefined {
	if (value === undefined || value === '') {
		return 'vscode-chat';
	}
	return value === 'none' ? undefined : value;
}

// Restricts destinations receiving the Copilot token to HTTPS (plain HTTP on loopback only).
export function tokenDestination(name: string, value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`${name} must be an absolute URL, got "${value}"`);
	}
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
		throw new Error(`${name} must use https (http allowed for loopback only): ${value}`);
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new Error(`${name} must not include credentials, query, or fragment: ${value}`);
	}
	return url.origin + url.pathname.replace(/\/+$/, '');
}
