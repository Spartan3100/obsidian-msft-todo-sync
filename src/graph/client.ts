import { requestUrl, RequestUrlResponse } from "obsidian";
import { AuthManager } from "../auth/pkce";
import {
	ChecklistItem,
	GraphCollection,
	TaskFileAttachment,
	TodoTask,
	TodoTaskList,
} from "./types";

/** Inline attachment upload is capped by Graph at 3 MB; larger needs an upload session. */
export const INLINE_ATTACHMENT_MAX = 3 * 1024 * 1024;

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const MAX_RETRIES = 5;


/** Error carrying the HTTP status so callers can special-case (e.g. 410 delta). */
export class GraphError extends Error {
	status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "GraphError";
		this.status = status;
	}
}

export interface TasksDeltaResult {
	tasks: TodoTask[];
	deltaLink: string | null;
}

/**
 * Thin wrapper over Obsidian's requestUrl for Microsoft Graph.
 *
 * IMPORTANT: uses requestUrl, never fetch — the renderer hits CORS on
 * graph.microsoft.com otherwise (see spec §17).
 *
 * Handles: bearer injection, one silent 401 refresh+retry, and 429/503
 * backoff honoring Retry-After with exponential fallback.
 */
export class GraphClient {
	private auth: AuthManager;

	constructor(auth: AuthManager) {
		this.auth = auth;
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => window.setTimeout(resolve, ms));
	}

	private parseRetryAfter(res: RequestUrlResponse, attempt: number): number {
		const header =
			res.headers?.["retry-after"] ?? res.headers?.["Retry-After"];
		if (header) {
			const secs = parseInt(header, 10);
			if (!isNaN(secs)) return secs * 1000;
		}
		// Exponential fallback: 1s, 2s, 4s, ... capped at 30s, with jitter.
		return Math.min(30000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 500);
	}

	/**
	 * Core request. `path` may be a Graph-relative path ("/me/todo/lists")
	 * or a full URL (used for nextLink / deltaLink continuation).
	 */
	async request<T>(
		method: string,
		path: string,
		body?: unknown,
		extraHeaders?: Record<string, string>
	): Promise<T> {
		const url = path.startsWith("http") ? path : `${GRAPH_BASE}${path}`;
		// Never attach the bearer token to a non-Graph host. `path` can be a full
		// URL from a server-supplied nextLink/deltaLink; guard against one ever
		// pointing off-host so the access token can't leak to another origin.
		if (path.startsWith("http")) {
			let host = "";
			try {
				host = new URL(url).hostname;
			} catch {
				throw new GraphError(`Refusing request to malformed URL.`, 0);
			}
			if (host !== "graph.microsoft.com") {
				throw new GraphError(`Refusing to send credentials to unexpected host: ${host}`, 0);
			}
		}
		let refreshedOn401 = false;

		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			const token = await this.auth.getAccessToken();
			const headers: Record<string, string> = {
				Authorization: `Bearer ${token}`,
				...(extraHeaders ?? {}),
			};
			if (body !== undefined) headers["Content-Type"] = "application/json";

			const res = await requestUrl({
				url,
				method,
				headers,
				body: body !== undefined ? JSON.stringify(body) : undefined,
				throw: false,
			});

			// Success (including 204 No Content).
			if (res.status >= 200 && res.status < 300) {
				if (res.status === 204 || !res.text) return undefined as T;
				return res.json as T;
			}

			// Expired/invalid access token — refresh once, then retry.
			if (res.status === 401 && !refreshedOn401) {
				refreshedOn401 = true;
				await this.auth.refresh();
				continue;
			}

			// Throttled or transient server error — back off and retry.
			if ((res.status === 429 || res.status === 503) && attempt < MAX_RETRIES) {
				await this.sleep(this.parseRetryAfter(res, attempt));
				continue;
			}

			// Non-retryable failure — surface a useful message.
			const detail = this.errorMessage(res);
			throw new GraphError(
				`Graph ${method} ${url} failed (${res.status}): ${detail}`,
				res.status
			);
		}
		throw new GraphError(
			`Graph ${method} ${url} failed after ${MAX_RETRIES} retries.`,
			429
		);
	}

	private errorMessage(res: RequestUrlResponse): string {
		try {
			const j = res.json as { error?: { message?: string; code?: string } };
			if (j?.error?.message) return j.error.message;
		} catch {
			/* fall through */
		}
		return res.text?.slice(0, 300) ?? "no body";
	}

	/** Fetch every page of a Graph collection following @odata.nextLink. */
	private async collectAll<T>(firstPath: string): Promise<T[]> {
		const items: T[] = [];
		let next: string | undefined = firstPath;
		while (next) {
			const page: GraphCollection<T> = await this.request<GraphCollection<T>>(
				"GET",
				next
			);
			items.push(...page.value);
			next = page["@odata.nextLink"];
		}
		return items;
	}

	// ---- Phase 1: lists -----------------------------------------------------

	async listTaskLists(): Promise<TodoTaskList[]> {
		return this.collectAll<TodoTaskList>("/me/todo/lists");
	}

	// ---- Phase 2: tasks + delta --------------------------------------------

	async listTasks(listId: string): Promise<TodoTask[]> {
		return this.collectAll<TodoTask>(
			`/me/todo/lists/${encodeURIComponent(listId)}/tasks`
		);
	}

	/**
	 * Delta pull for one list. Pass the stored deltaLink for an incremental
	 * poll, or omit for a full initial sync. Follows nextLink pages and returns
	 * the final @odata.deltaLink to persist.
	 */
	async getTasksDelta(listId: string, deltaLink?: string): Promise<TasksDeltaResult> {
		let url: string | undefined =
			deltaLink && deltaLink.length > 0
				? deltaLink
				: `/me/todo/lists/${encodeURIComponent(listId)}/tasks/delta`;

		const tasks: TodoTask[] = [];
		let newDelta: string | null = null;

		while (url) {
			const page: GraphCollection<TodoTask> = await this.request<
				GraphCollection<TodoTask>
			>("GET", url);
			tasks.push(...page.value);
			if (page["@odata.nextLink"]) {
				url = page["@odata.nextLink"];
				continue;
			}
			newDelta = page["@odata.deltaLink"] ?? null;
			url = undefined;
		}
		return { tasks, deltaLink: newDelta };
	}

	// ---- Phase 3: task writes ----------------------------------------------

	async createTask(listId: string, body: Partial<TodoTask>): Promise<TodoTask> {
		return this.request<TodoTask>(
			"POST",
			`/me/todo/lists/${encodeURIComponent(listId)}/tasks`,
			body
		);
	}

	async updateTask(
		listId: string,
		taskId: string,
		body: Partial<TodoTask>
	): Promise<TodoTask> {
		return this.request<TodoTask>(
			"PATCH",
			`/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
			body
		);
	}

	async deleteTask(listId: string, taskId: string): Promise<void> {
		await this.request<void>(
			"DELETE",
			`/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`
		);
	}

	async createList(displayName: string): Promise<TodoTaskList> {
		return this.request<TodoTaskList>("POST", "/me/todo/lists", { displayName });
	}

	async deleteList(listId: string): Promise<void> {
		await this.request<void>("DELETE", `/me/todo/lists/${encodeURIComponent(listId)}`);
	}

	// ---- checklist items (subtasks) ----------------------------------------

	private checklistBase(listId: string, taskId: string): string {
		return `/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}/checklistItems`;
	}

	async listChecklistItems(listId: string, taskId: string): Promise<ChecklistItem[]> {
		const res = await this.request<GraphCollection<ChecklistItem>>(
			"GET",
			this.checklistBase(listId, taskId)
		);
		return res.value;
	}

	async createChecklistItem(
		listId: string,
		taskId: string,
		displayName: string
	): Promise<ChecklistItem> {
		return this.request<ChecklistItem>("POST", this.checklistBase(listId, taskId), {
			displayName,
		});
	}

	async updateChecklistItem(
		listId: string,
		taskId: string,
		itemId: string,
		patch: Partial<ChecklistItem>
	): Promise<ChecklistItem> {
		return this.request<ChecklistItem>(
			"PATCH",
			`${this.checklistBase(listId, taskId)}/${encodeURIComponent(itemId)}`,
			patch
		);
	}

	async deleteChecklistItem(listId: string, taskId: string, itemId: string): Promise<void> {
		await this.request<void>(
			"DELETE",
			`${this.checklistBase(listId, taskId)}/${encodeURIComponent(itemId)}`
		);
	}

	// ---- task file attachments (images become Microsoft-owned) -------------

	private attachmentBase(listId: string, taskId: string): string {
		return `/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}/attachments`;
	}

	/** List a task's attachments (metadata only — no contentBytes). */
	async listTaskAttachments(listId: string, taskId: string): Promise<TaskFileAttachment[]> {
		const res = await this.request<GraphCollection<TaskFileAttachment>>(
			"GET",
			this.attachmentBase(listId, taskId)
		);
		return res.value;
	}

	/** Fetch one attachment including its base64 `contentBytes`. */
	async getTaskAttachment(
		listId: string,
		taskId: string,
		attachmentId: string
	): Promise<TaskFileAttachment> {
		return this.request<TaskFileAttachment>(
			"GET",
			`${this.attachmentBase(listId, taskId)}/${encodeURIComponent(attachmentId)}`
		);
	}

	/** Create an inline attachment (caller must ensure size < INLINE_ATTACHMENT_MAX). */
	async createTaskAttachment(
		listId: string,
		taskId: string,
		name: string,
		contentType: string,
		contentBytesBase64: string
	): Promise<TaskFileAttachment> {
		return this.request<TaskFileAttachment>("POST", this.attachmentBase(listId, taskId), {
			"@odata.type": "#microsoft.graph.taskFileAttachment",
			name,
			contentType,
			contentBytes: contentBytesBase64,
		});
	}

	async deleteTaskAttachment(listId: string, taskId: string, attachmentId: string): Promise<void> {
		await this.request<void>(
			"DELETE",
			`${this.attachmentBase(listId, taskId)}/${encodeURIComponent(attachmentId)}`
		);
	}

	// ---- Phase 9: calendar events ------------------------------------------

	async createEvent(body: unknown): Promise<{ id: string }> {
		return this.request<{ id: string }>("POST", "/me/events", body);
	}

	async updateEvent(eventId: string, body: unknown): Promise<{ id: string }> {
		return this.request<{ id: string }>(
			"PATCH",
			`/me/events/${encodeURIComponent(eventId)}`,
			body
		);
	}

	async deleteEvent(eventId: string): Promise<void> {
		await this.request<void>("DELETE", `/me/events/${encodeURIComponent(eventId)}`);
	}

	/** Minimal identity check used to confirm sign-in worked. */
	async getMe(): Promise<{ displayName?: string; userPrincipalName?: string }> {
		return this.request("GET", "/me?$select=displayName,userPrincipalName");
	}

	// ---- open extensions on a task list (roamed plugin state) ---------------
	//
	// todoTaskList supports open extensions, which live in the user's M365
	// mailbox and roam across every install of this plugin. We use them to store
	// plugin state (settings, manual order) so a fresh Obsidian install rehydrates
	// from Microsoft after sign-in. Only this plugin reads them.

	/** Read a named open extension's custom properties, or null if it doesn't exist. */
	async getListExtension<T>(listId: string, extensionName: string): Promise<T | null> {
		try {
			const ext = await this.request<T>(
				"GET",
				`/me/todo/lists/${encodeURIComponent(listId)}/extensions/${extensionName}`
			);
			return ext ?? null;
		} catch (e) {
			// Not created yet — expected on first use, not an error.
			if (e instanceof GraphError && e.status === 404) return null;
			throw e;
		}
	}

	/** Upsert a named open extension: PATCH it, creating it on first use. */
	async saveListExtension(
		listId: string,
		extensionName: string,
		data: Record<string, unknown>
	): Promise<void> {
		const base = `/me/todo/lists/${encodeURIComponent(listId)}/extensions`;
		const payload = {
			"@odata.type": "microsoft.graph.openTypeExtension",
			extensionName,
			...data,
		};
		try {
			await this.request<void>("PATCH", `${base}/${extensionName}`, payload);
		} catch (e) {
			if (e instanceof GraphError && e.status === 404) {
				await this.request<void>("POST", base, payload);
				return;
			}
			throw e;
		}
	}

	/** The user's default To Do list id (a stable anchor for roamed state). */
	async getDefaultListId(): Promise<string | null> {
		const lists = await this.listTaskLists();
		const def = lists.find((l) => l.wellknownListName === "defaultList") ?? lists[0];
		return def?.id ?? null;
	}
}
