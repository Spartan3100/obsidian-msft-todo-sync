// Microsoft Graph To Do / Calendar typings.
// Only the fields the plugin reads or writes are declared; Graph returns more.

export type TaskStatus =
	| "notStarted"
	| "inProgress"
	| "completed"
	| "waitingOnOthers"
	| "deferred";

export type Importance = "low" | "normal" | "high";

/** Graph represents dates as an object with an IANA/Windows time-zone string. */
export interface DateTimeTimeZone {
	dateTime: string; // e.g. "2026-07-15T00:00:00.0000000"
	timeZone: string; // e.g. "UTC" or "Pacific Standard Time"
}

export interface ItemBody {
	content: string;
	contentType: "text" | "html";
}

export interface PatternedRecurrence {
	pattern: Record<string, unknown>;
	range: Record<string, unknown>;
}

export interface TodoTaskList {
	id: string;
	displayName: string;
	isOwner?: boolean;
	isShared?: boolean;
	wellknownListName?: string; // "none" | "defaultList" | "flaggedEmails"
}

export interface ChecklistItem {
	id: string;
	displayName: string;
	isChecked: boolean;
	createdDateTime?: string;
}

export interface TodoTask {
	id: string;
	title: string;
	status: TaskStatus;
	importance?: Importance;
	body?: ItemBody;
	isReminderOn?: boolean;
	createdDateTime?: string;
	lastModifiedDateTime?: string;
	completedDateTime?: DateTimeTimeZone;
	dueDateTime?: DateTimeTimeZone;
	reminderDateTime?: DateTimeTimeZone;
	recurrence?: PatternedRecurrence | null;
	checklistItems?: ChecklistItem[];
	// present in delta responses for deleted items
	"@removed"?: { reason: string };
}

/** A file attached to a To Do task (image/doc). `contentBytes` (base64) is
 *  only populated when GETting a single attachment, not in the list. */
export interface TaskFileAttachment {
	id: string;
	name: string;
	contentType?: string;
	size?: number;
	contentBytes?: string;
}

/** Standard Graph collection envelope. */
export interface GraphCollection<T> {
	value: T[];
	"@odata.nextLink"?: string;
	"@odata.deltaLink"?: string;
}
