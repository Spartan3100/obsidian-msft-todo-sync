import { PatternedRecurrence } from "./graph/types";

export type RepeatKind = "daily" | "weekdays" | "weekly" | "monthly" | "yearly";
export type Freq = "daily" | "weekly" | "monthly" | "yearly";

/** When a recurrence stops. `never` = open-ended; `onDate` = last date it may
 *  occur; `after` = a fixed number of occurrences. */
export type RecurrenceEnd =
	| { kind: "never" }
	| { kind: "onDate"; onDate: string } // YYYY-MM-DD
	| { kind: "after"; count: number };

/** A richer, editable recurrence description (supports weekly day selection
 *  and a stop condition). */
export interface RecurrenceSpec {
	type: Freq;
	interval: number;
	daysOfWeek?: string[]; // for weekly
	end?: RecurrenceEnd; // defaults to { kind: "never" }
}

/** Build the Graph recurrenceRange for a stop condition anchored at startDate. */
function buildRange(startDate: string, end?: RecurrenceEnd): Record<string, unknown> {
	if (end?.kind === "onDate" && end.onDate) {
		return { type: "endDate", startDate, endDate: end.onDate };
	}
	if (end?.kind === "after" && end.count > 0) {
		return { type: "numbered", startDate, numberOfOccurrences: end.count };
	}
	return { type: "noEnd", startDate };
}

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];
export const DOW = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
export const DOW_SHORT = ["S", "M", "T", "W", "T", "F", "S"];

/**
 * Build a Microsoft To Do patternedRecurrence for a common repeat option.
 * `startDate` (YYYY-MM-DD) anchors the pattern; defaults to today.
 */
export function buildRecurrence(kind: RepeatKind, startDate: string): PatternedRecurrence {
	const start = new Date(`${startDate}T00:00:00`);
	const range = { type: "noEnd", startDate };

	switch (kind) {
		case "daily":
			return { pattern: { type: "daily", interval: 1 }, range };
		case "weekdays":
			return {
				pattern: { type: "weekly", interval: 1, daysOfWeek: WEEKDAYS, firstDayOfWeek: "sunday" },
				range,
			};
		case "weekly":
			return {
				pattern: {
					type: "weekly",
					interval: 1,
					daysOfWeek: [DOW[start.getDay()]],
					firstDayOfWeek: "sunday",
				},
				range,
			};
		case "monthly":
			return {
				pattern: { type: "absoluteMonthly", interval: 1, dayOfMonth: start.getDate() },
				range,
			};
		case "yearly":
			return {
				pattern: {
					type: "absoluteYearly",
					interval: 1,
					month: start.getMonth() + 1,
					dayOfMonth: start.getDate(),
				},
				range,
			};
	}
}

/** Build a recurrence from a rich spec (weekly can name specific days, plus an
 *  optional stop condition). */
export function buildFromSpec(spec: RecurrenceSpec, startDate: string): PatternedRecurrence {
	const range = buildRange(startDate, spec.end);
	const interval = Math.max(1, spec.interval || 1);
	const start = new Date(`${startDate}T00:00:00`);
	switch (spec.type) {
		case "daily":
			return { pattern: { type: "daily", interval }, range };
		case "weekly": {
			const days = spec.daysOfWeek && spec.daysOfWeek.length ? spec.daysOfWeek : [DOW[start.getDay()]];
			return {
				pattern: { type: "weekly", interval, daysOfWeek: days, firstDayOfWeek: "sunday" },
				range,
			};
		}
		case "monthly":
			return { pattern: { type: "absoluteMonthly", interval, dayOfMonth: start.getDate() }, range };
		case "yearly":
			return {
				pattern: {
					type: "absoluteYearly",
					interval,
					month: start.getMonth() + 1,
					dayOfMonth: start.getDate(),
				},
				range,
			};
	}
}

/** Parse an existing recurrence back into an editable spec. */
export function parseSpec(rec?: PatternedRecurrence | null): RecurrenceSpec | null {
	if (!rec?.pattern) return null;
	const p = rec.pattern as { type?: string; interval?: number; daysOfWeek?: string[] };
	const map: Record<string, Freq> = {
		daily: "daily",
		weekly: "weekly",
		absoluteMonthly: "monthly",
		relativeMonthly: "monthly",
		absoluteYearly: "yearly",
		relativeYearly: "yearly",
	};
	const type = p.type ? map[p.type] : undefined;
	if (!type) return null;

	const r = (rec.range ?? {}) as {
		type?: string;
		endDate?: string;
		numberOfOccurrences?: number;
	};
	let end: RecurrenceEnd = { kind: "never" };
	if (r.type === "endDate" && r.endDate) end = { kind: "onDate", onDate: r.endDate };
	else if (r.type === "numbered" && r.numberOfOccurrences) {
		end = { kind: "after", count: r.numberOfOccurrences };
	}

	return { type, interval: p.interval || 1, daysOfWeek: p.daysOfWeek, end };
}

/** Short human label for an existing recurrence (for badges/menus). */
export function describeRecurrence(rec?: PatternedRecurrence | null): string | null {
	if (!rec?.pattern) return null;
	const p = rec.pattern as { type?: string; interval?: number; daysOfWeek?: string[] };
	let base: string;
	switch (p.type) {
		case "daily":
			base = p.interval && p.interval > 1 ? `Every ${p.interval} days` : "Daily";
			break;
		case "weekly": {
			const days = p.daysOfWeek ?? [];
			base =
				days.length === 5 && !days.includes("saturday") && !days.includes("sunday")
					? "Weekdays"
					: "Weekly";
			break;
		}
		case "absoluteMonthly":
		case "relativeMonthly":
			base = "Monthly";
			break;
		case "absoluteYearly":
		case "relativeYearly":
			base = "Yearly";
			break;
		default:
			base = "Repeats";
	}

	const r = (rec.range ?? {}) as {
		type?: string;
		endDate?: string;
		numberOfOccurrences?: number;
	};
	if (r.type === "endDate" && r.endDate) return `${base} until ${r.endDate}`;
	if (r.type === "numbered" && r.numberOfOccurrences) return `${base} ×${r.numberOfOccurrences}`;
	return base;
}
