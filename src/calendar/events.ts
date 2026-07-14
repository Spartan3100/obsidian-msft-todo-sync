import { GraphClient } from "../graph/client";
import { TodoTask } from "../graph/types";
import { graphDateOnly } from "../parser/tasks";
import { MsftTodoSettings } from "../settings";
import { TaskRow } from "../sync/state";

/**
 * Calendar events (spec §11). OFF by default. One-way task -> event: only tasks
 * carrying an explicit marker (📆 or #event) with a due date become Outlook
 * events. Editing the event in Outlook does not flow back (v1).
 */

const MARKER_RE = /(📆|#event\b)/;

export function hasEventMarker(title: string): boolean {
	return MARKER_RE.test(title ?? "");
}

function cleanSubject(title: string): string {
	return (title ?? "").replace(/📆/g, "").replace(/#event\b/g, "").replace(/\s+/g, " ").trim();
}

function addDay(date: string): string {
	const d = new Date(`${date}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + 1);
	return d.toISOString().slice(0, 10);
}

function eventSignature(t: TodoTask): string {
	return `${graphDateOnly(t.dueDateTime) ?? ""}|${cleanSubject(t.title ?? "")}|${t.reminderDateTime?.dateTime ?? ""}`;
}

function buildEventBody(t: TodoTask, s: MsftTodoSettings, userEmail?: string): unknown {
	const due = graphDateOnly(t.dueDateTime)!;
	const rem = t.reminderDateTime;

	let start: unknown;
	let end: unknown;
	let isAllDay: boolean;
	if (rem?.dateTime) {
		const startDate = new Date(rem.dateTime);
		const endDate = new Date(startDate.getTime() + 60 * 60 * 1000);
		start = { dateTime: rem.dateTime, timeZone: rem.timeZone || "UTC" };
		end = { dateTime: endDate.toISOString().replace("Z", ""), timeZone: rem.timeZone || "UTC" };
		isAllDay = false;
	} else {
		start = { dateTime: `${due}T00:00:00.0000000`, timeZone: "UTC" };
		end = { dateTime: `${addDay(due)}T00:00:00.0000000`, timeZone: "UTC" };
		isAllDay = true;
	}

	const body: Record<string, unknown> = {
		subject: cleanSubject(t.title ?? "(untitled)"),
		isReminderOn: true,
		reminderMinutesBeforeStart: s.reminderMinutesBeforeStart,
		start,
		end,
		isAllDay,
	};
	if (s.emailInviteCopy && userEmail) {
		body.attendees = [
			{ emailAddress: { address: userEmail, name: userEmail }, type: "required" },
		];
	}
	return body;
}

export class CalendarManager {
	constructor(
		private graph: GraphClient,
		private getSettings: () => MsftTodoSettings,
		private getUserEmail: () => Promise<string | undefined>
	) {}

	/** Ensure the event for one task matches the task. Returns true if state changed. */
	async reconcileRow(row: TaskRow): Promise<boolean> {
		if (!this.getSettings().createCalendarEvents) return false;
		const t = row.ms;
		const want =
			hasEventMarker(t.title ?? "") &&
			!!graphDateOnly(t.dueDateTime) &&
			t.status !== "completed";

		if (want) {
			const sig = eventSignature(t);
			if (!row.eventId) {
				const email = await this.getUserEmail();
				const e = await this.graph.createEvent(buildEventBody(t, this.getSettings(), email));
				row.eventId = e.id;
				row.eventSig = sig;
				return true;
			}
			if (row.eventSig !== sig) {
				const email = await this.getUserEmail();
				await this.graph.updateEvent(row.eventId, buildEventBody(t, this.getSettings(), email));
				row.eventSig = sig;
				return true;
			}
			return false;
		}

		// No longer wanted (unmarked, completed, or due removed) — cancel it.
		if (row.eventId) {
			await this.deleteFor(row);
			return true;
		}
		return false;
	}

	async deleteFor(row: TaskRow): Promise<void> {
		if (!row.eventId) return;
		try {
			await this.graph.deleteEvent(row.eventId);
		} catch (e) {
			console.error("[msft-todo-sync] delete event failed:", (e as Error).message);
		}
		row.eventId = undefined;
		row.eventSig = undefined;
	}
}
