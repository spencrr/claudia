import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { tokenDestination, type Config } from './config.ts';
import type { Logger } from './log.ts';

const execFileAsync = promisify(execFile);

export interface UpstreamSession {
	readonly token: string;
	readonly apiUrl: string;
	readonly login: string | undefined;
	readonly plan: string | undefined;
}

export interface UpstreamResolver {
	get(): Promise<UpstreamSession>;
	invalidate(): void;
}

export interface UpstreamDeps {
	readonly fetch: typeof globalThis.fetch;
	readonly resolveToken: (config: Config) => Promise<string>;
	readonly now: () => number;
}

const DEFAULT_CAPI_URL = 'https://api.githubcopilot.com';
const USER_API_VERSION = '2025-04-01';
const SESSION_TTL_MS = 30 * 60 * 1000;

export async function resolveGitHubToken(config: Pick<Config, 'githubToken' | 'githubUser'>): Promise<string> {
	if (config.githubToken) {
		return validToken(config.githubToken, 'GITHUB_TOKEN');
	}
	const args = ['auth', 'token', ...(config.githubUser ? ['--user', config.githubUser] : [])];
	let token = '';
	try {
		// Pin cwd to homedir so Windows does not resolve a local gh.exe from an untrusted directory.
		const { stdout } = await execFileAsync('gh', args, { timeout: 10_000, windowsHide: true, cwd: homedir() });
		token = stdout.trim();
	} catch (err) {
		throw new Error(`No GitHub token: set GITHUB_TOKEN or run \`gh auth login\` (${describe(err)})`);
	}
	if (!token) {
		throw new Error(`No GitHub token: \`gh ${args.join(' ')}\` returned nothing`);
	}
	return validToken(token, `gh ${args.join(' ')}`);
}

// Reject invalid header values before fetch throws with the token in its error message.
function validToken(token: string, source: string): string {
	// eslint-disable-next-line no-control-regex
	if (!/^[\x21-\x7e]+$/.test(token)) {
		throw new Error(`${source} is not a valid token`);
	}
	return token;
}

export function createUpstreamResolver(config: Config, log: Logger, deps: Partial<UpstreamDeps> = {}): UpstreamResolver {
	const { fetch, resolveToken, now }: UpstreamDeps = {
		fetch: globalThis.fetch,
		resolveToken: resolveGitHubToken,
		now: Date.now,
		...deps,
	};
	let cached: { session: UpstreamSession; expiresAt: number } | undefined;
	let pending: Promise<UpstreamSession> | undefined;

	const build = async (): Promise<UpstreamSession> => {
		const token = await resolveToken(config);
		if (config.capiUrl) {
			log.info(`using CAPI override ${config.capiUrl}`);
			return { token, apiUrl: config.capiUrl, login: undefined, plan: undefined };
		}
		const session = await discover(config.githubApiUrl, token, fetch);
		log.info(`Copilot session: login=${session.login ?? '?'} plan=${session.plan ?? '?'} api=${session.apiUrl}`);
		return session;
	};

	return {
		get() {
			if (cached && cached.expiresAt > now()) {
				return Promise.resolve(cached.session);
			}
			pending ??= build()
				.then(session => {
					cached = { session, expiresAt: now() + SESSION_TTL_MS };
					return session;
				})
				.finally(() => { pending = undefined; });
			return pending;
		},
		invalidate() {
			cached = undefined;
		},
	};
}

interface CopilotUserResponse {
	readonly login?: string;
	readonly copilot_plan?: string;
	readonly endpoints?: { readonly api?: string };
}

async function discover(githubApiUrl: string, token: string, fetch: typeof globalThis.fetch): Promise<UpstreamSession> {
	const response = await fetch(`${githubApiUrl}/copilot_internal/user`, {
		headers: {
			'Authorization': `Bearer ${token}`,
			'Accept': 'application/json',
			'X-GitHub-Api-Version': USER_API_VERSION,
		},
	});
	if (!response.ok) {
		const body = await response.text().catch(() => '');
		throw new Error(`Copilot discovery failed: HTTP ${response.status} ${body.slice(0, 200)}`);
	}
	const user = await response.json() as CopilotUserResponse;
	return {
		token,
		apiUrl: tokenDestination('endpoints.api', user.endpoints?.api ?? DEFAULT_CAPI_URL),
		login: user.login,
		plan: user.copilot_plan,
	};
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
