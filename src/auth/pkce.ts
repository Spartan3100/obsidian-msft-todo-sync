import { requestUrl } from "obsidian";
import { AuthState, AuthStore } from "./secureStore";

/**
 * PKCE (S256) auth-code flow for a Microsoft Entra **public client**.
 *
 * Config (clientId/tenant) and the refresh token are read from and written to
 * an injected AuthStore, which keeps them encrypted and outside the vault
 * (see secureStore.ts). The access token lives only in memory.
 *
 * No tokens are ever logged or placed in URLs beyond the required exchange body.
 */

export const REDIRECT_URI = "obsidian://msft-todo-auth";

// offline_access -> refresh token. The rest cover every phase so the user
// consents once. Calendars.ReadWrite is requested up front though calendar
// features stay dark until Phase 9.
const SCOPES = "offline_access User.Read Tasks.ReadWrite Calendars.ReadWrite";

// Refresh this many ms before the token actually expires.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

interface TokenResponse {
	access_token: string;
	refresh_token?: string;
	expires_in: number; // seconds
	token_type: string;
	scope?: string;
	error?: string;
	error_description?: string;
}

// ---- crypto helpers (Web Crypto, available in the Electron renderer) --------

function base64UrlEncode(bytes: ArrayBuffer | Uint8Array): string {
	const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let str = "";
	for (let i = 0; i < arr.length; i++) str += String.fromCharCode(arr[i]);
	return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomUrlSafe(byteLength: number): string {
	const buf = new Uint8Array(byteLength);
	crypto.getRandomValues(buf);
	return base64UrlEncode(buf);
}

async function sha256(input: string): Promise<ArrayBuffer> {
	const data = new TextEncoder().encode(input);
	return crypto.subtle.digest("SHA-256", data);
}

// ---- auth manager -----------------------------------------------------------

export class AuthManager {
	private store: AuthStore;
	private state: AuthState;

	private accessToken: string | null = null;
	private expiresAt = 0; // epoch ms

	private pendingVerifier: string | null = null;
	private pendingState: string | null = null;

	constructor(store: AuthStore) {
		this.store = store;
		this.state = store.load();
	}

	getClientId(): string {
		return this.state.clientId;
	}

	getTenant(): string {
		return this.state.tenant;
	}

	isConfigured(): boolean {
		return !!this.state.clientId.trim();
	}

	isSignedIn(): boolean {
		return !!this.state.refreshToken;
	}

	storeLocation(): string {
		return this.store.location();
	}

	encryptionScheme(): string {
		return this.store.encryptionScheme();
	}

	/** Persist clientId/tenant (from the setup wizard or settings). */
	async setConfig(clientId: string, tenant: string): Promise<void> {
		this.state.clientId = clientId.trim();
		this.state.tenant = tenant.trim() || "common";
		await this.store.save(this.state);
	}

	private authorityBase(): string {
		const tenant = this.state.tenant?.trim() || "common";
		return `https://login.microsoftonline.com/${encodeURIComponent(tenant)}`;
	}

	/**
	 * Build the authorize URL and stash the PKCE verifier + state.
	 * Caller opens the returned URL in the external browser.
	 */
	async beginSignIn(): Promise<string> {
		if (!this.state.clientId.trim()) {
			throw new Error("Client ID is not set. Run the setup guide first.");
		}
		const verifier = randomUrlSafe(48); // ~64 chars, within 43-128 spec
		const challenge = base64UrlEncode(await sha256(verifier));
		const state = randomUrlSafe(16);

		this.pendingVerifier = verifier;
		this.pendingState = state;

		const params = new URLSearchParams({
			client_id: this.state.clientId.trim(),
			response_type: "code",
			redirect_uri: REDIRECT_URI,
			response_mode: "query",
			scope: SCOPES,
			state,
			code_challenge: challenge,
			code_challenge_method: "S256",
			prompt: "select_account",
		});
		return `${this.authorityBase()}/oauth2/v2.0/authorize?${params.toString()}`;
	}

	/** Called by the protocol handler with the returned code + state. */
	async completeSignIn(code: string, state: string): Promise<void> {
		if (!this.pendingVerifier || !this.pendingState) {
			throw new Error("No sign-in is in progress. Start again from settings.");
		}
		if (state !== this.pendingState) {
			this.clearPending();
			throw new Error("OAuth state mismatch — sign-in rejected for safety.");
		}
		const verifier = this.pendingVerifier;
		this.clearPending();

		const body = new URLSearchParams({
			client_id: this.state.clientId.trim(),
			grant_type: "authorization_code",
			code,
			redirect_uri: REDIRECT_URI,
			code_verifier: verifier,
			scope: SCOPES,
		});
		const token = await this.postToken(body);
		this.applyToken(token);
		if (token.refresh_token) {
			this.state.refreshToken = token.refresh_token;
			await this.store.save(this.state);
		}
	}

	/** Returns a valid access token, refreshing proactively if near expiry. */
	async getAccessToken(): Promise<string> {
		if (this.accessToken && Date.now() < this.expiresAt - REFRESH_SKEW_MS) {
			return this.accessToken;
		}
		await this.refresh();
		if (!this.accessToken) throw new Error("Unable to acquire an access token.");
		return this.accessToken;
	}

	/** Force a refresh (used on a 401 as well as proactively). */
	async refresh(): Promise<void> {
		if (!this.state.refreshToken) {
			throw new Error("Not signed in. Sign in from plugin settings.");
		}
		const body = new URLSearchParams({
			client_id: this.state.clientId.trim(),
			grant_type: "refresh_token",
			refresh_token: this.state.refreshToken,
			redirect_uri: REDIRECT_URI,
			scope: SCOPES,
		});
		const token = await this.postToken(body);
		this.applyToken(token);
		// Entra rotates refresh tokens — persist the new one when present.
		if (token.refresh_token) {
			this.state.refreshToken = token.refresh_token;
			await this.store.save(this.state);
		}
	}

	async signOut(): Promise<void> {
		this.state.refreshToken = null;
		this.accessToken = null;
		this.expiresAt = 0;
		this.clearPending();
		await this.store.save(this.state);
	}

	// ---- internals ----------------------------------------------------------

	private applyToken(token: TokenResponse) {
		this.accessToken = token.access_token;
		this.expiresAt = Date.now() + token.expires_in * 1000;
	}

	private clearPending() {
		this.pendingVerifier = null;
		this.pendingState = null;
	}

	private async postToken(body: URLSearchParams): Promise<TokenResponse> {
		const res = await requestUrl({
			url: `${this.authorityBase()}/oauth2/v2.0/token`,
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: body.toString(),
			throw: false,
		});
		let json: TokenResponse;
		try {
			json = res.json as TokenResponse;
		} catch {
			throw new Error(`Token endpoint returned status ${res.status}.`);
		}
		if (res.status >= 400 || json.error) {
			// If the refresh token is invalid/expired, drop it so the UI shows
			// signed-out state instead of retrying forever.
			if (body.get("grant_type") === "refresh_token") {
				this.state.refreshToken = null;
				await this.store.save(this.state);
			}
			const desc = json.error_description || json.error || `HTTP ${res.status}`;
			throw new Error(`Microsoft auth error: ${desc}`);
		}
		return json;
	}
}
