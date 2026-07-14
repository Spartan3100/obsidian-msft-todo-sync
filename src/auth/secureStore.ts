import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

/**
 * Credential store that lives OUTSIDE the Obsidian vault and encrypts its
 * contents at rest.
 *
 * Why out-of-vault: the vault may be in OneDrive/iCloud/etc. Anything written
 * inside it is replicated to the cloud and every synced device. The refresh
 * token is a live credential, so it must not ride that sync. We write to a
 * per-vault folder under the OS local (non-roaming) app-data directory.
 *
 * Why encrypted: defense in depth if the local file is copied off the machine.
 * Preferred cipher is Electron safeStorage (OS keystore — DPAPI on Windows,
 * Keychain on macOS). If safeStorage is unavailable in this Electron build we
 * fall back to AES-256-GCM with a locally generated key kept beside the file.
 *
 * Client ID + Tenant are NOT secrets, but they identify the org, so they live
 * here too (encrypted with everything else) rather than in the synced vault.
 */

export interface AuthState {
	clientId: string;
	tenant: string;
	refreshToken: string | null;
}

export interface AuthStore {
	load(): AuthState;
	save(state: AuthState): Promise<void>;
	clear(): Promise<void>;
	/** Human-readable on-disk location, for display in settings. */
	location(): string;
	/** Which at-rest scheme is active ("OS keystore" | "AES-256-GCM"). */
	encryptionScheme(): string;
}

type Envelope =
	| { v: 1; scheme: "safeStorage"; data: string }
	| { v: 1; scheme: "aes-256-gcm"; iv: string; tag: string; data: string };

// ---- OS local app-data (non-roaming, non-synced) ----------------------------

function appDataDir(): string {
	if (process.platform === "win32") {
		return process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
	}
	if (process.platform === "darwin") {
		return path.join(os.homedir(), "Library", "Application Support");
	}
	return process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
}

/**
 * Per-vault local (non-synced) data directory for this plugin. Used for both the
 * encrypted credential store and the sync-state file, so neither rides cloud
 * sync (avoids leaking the token and avoids cross-device delta-token conflicts).
 */
export function pluginDataDir(vaultBasePath: string): string {
	const hash = crypto
		.createHash("sha256")
		.update(vaultBasePath || "default")
		.digest("hex")
		.slice(0, 16);
	return path.join(appDataDir(), "obsidian-msft-todo-sync", hash);
}

// ---- Electron safeStorage (best effort) -------------------------------------

interface SafeStorageLike {
	isEncryptionAvailable(): boolean;
	encryptString(plain: string): Buffer;
	decryptString(buf: Buffer): string;
}

function getSafeStorage(): SafeStorageLike | null {
	try {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const req = (window as any).require;
		if (!req) return null;
		const electron = req("electron");
		const ss: SafeStorageLike | undefined =
			electron?.safeStorage ?? electron?.remote?.safeStorage;
		if (ss && typeof ss.isEncryptionAvailable === "function" && ss.isEncryptionAvailable()) {
			return ss;
		}
	} catch {
		/* not available — fall back to AES */
	}
	return null;
}

// ---- AES-256-GCM fallback ---------------------------------------------------

function loadOrCreateKey(keyPath: string): Buffer {
	if (fs.existsSync(keyPath)) return fs.readFileSync(keyPath);
	const key = crypto.randomBytes(32);
	fs.writeFileSync(keyPath, key, { mode: 0o600 });
	return key;
}

function aesEncrypt(plain: string, key: Buffer): Envelope {
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
	const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return {
		v: 1,
		scheme: "aes-256-gcm",
		iv: iv.toString("base64"),
		tag: tag.toString("base64"),
		data: enc.toString("base64"),
	};
}

function aesDecrypt(env: Extract<Envelope, { scheme: "aes-256-gcm" }>, key: Buffer): string {
	const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
	decipher.setAuthTag(Buffer.from(env.tag, "base64"));
	const dec = Buffer.concat([
		decipher.update(Buffer.from(env.data, "base64")),
		decipher.final(),
	]);
	return dec.toString("utf8");
}

// ---- store ------------------------------------------------------------------

export class LocalAuthStore implements AuthStore {
	private dir: string;
	private file: string;
	private keyFile: string;
	private scheme = "OS keystore";

	constructor(vaultBasePath: string) {
		// Namespace per vault so multiple vaults don't share a token.
		this.dir = pluginDataDir(vaultBasePath);
		this.file = path.join(this.dir, "auth.json");
		this.keyFile = path.join(this.dir, "key.bin");
	}

	location(): string {
		return this.dir;
	}

	encryptionScheme(): string {
		return this.scheme;
	}

	load(): AuthState {
		try {
			if (!fs.existsSync(this.file)) return this.empty();
			const env = JSON.parse(fs.readFileSync(this.file, "utf8")) as Envelope;
			const json = this.decrypt(env);
			const rec = JSON.parse(json) as Partial<AuthState>;
			return {
				clientId: rec.clientId ?? "",
				tenant: rec.tenant ?? "common",
				refreshToken: rec.refreshToken ?? null,
			};
		} catch (e) {
			console.error(
				"[msft-todo-sync] could not read local credential store:",
				(e as Error).message
			);
			return this.empty();
		}
	}

	async save(state: AuthState): Promise<void> {
		fs.mkdirSync(this.dir, { recursive: true });
		const env = this.encrypt(JSON.stringify(state));
		fs.writeFileSync(this.file, JSON.stringify(env), { mode: 0o600 });
	}

	async clear(): Promise<void> {
		try {
			if (fs.existsSync(this.file)) fs.unlinkSync(this.file);
		} catch (e) {
			console.error("[msft-todo-sync] could not clear credential store:", (e as Error).message);
		}
	}

	private empty(): AuthState {
		return { clientId: "", tenant: "common", refreshToken: null };
	}

	private encrypt(plain: string): Envelope {
		const ss = getSafeStorage();
		if (ss) {
			this.scheme = "OS keystore";
			return { v: 1, scheme: "safeStorage", data: ss.encryptString(plain).toString("base64") };
		}
		this.scheme = "AES-256-GCM";
		return aesEncrypt(plain, loadOrCreateKey(this.keyFile));
	}

	private decrypt(env: Envelope): string {
		if (env.scheme === "safeStorage") {
			const ss = getSafeStorage();
			if (!ss) {
				throw new Error(
					"Credential file was written with the OS keystore, which is not available now."
				);
			}
			this.scheme = "OS keystore";
			return ss.decryptString(Buffer.from(env.data, "base64"));
		}
		this.scheme = "AES-256-GCM";
		return aesDecrypt(env, loadOrCreateKey(this.keyFile));
	}
}
