import { TodoTask } from "../graph/types";
import { graphDateOnly } from "../parser/tasks";

export interface CountPair {
	open: number;
	completed: number;
}

export interface Metrics {
	total: number;
	open: number;
	completed: number;
	completionRate: number; // 0..1
	perList: { name: string; open: number; completed: number }[];
	perPriority: { label: string; open: number; completed: number }[];
	overdueBuckets: { label: string; count: number }[];
	throughput: { week: string; created: number; completed: number }[];
}

export interface TaskWithList {
	task: TodoTask;
	listName: string;
}

function localToday(): string {
	const d = new Date();
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** ISO-ish year-week key from an ISO datetime, e.g. "2026-W28". */
function isoWeek(iso: string): string | null {
	const d = new Date(iso);
	if (isNaN(d.getTime())) return null;
	const tmp = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
	const day = tmp.getUTCDay() || 7;
	tmp.setUTCDate(tmp.getUTCDate() + 4 - day);
	const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
	const week = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
	return `${tmp.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function daysBetween(a: string, b: string): number {
	return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

/** Metrics computable immediately from Graph fields (spec §9). */
export function computeMetrics(items: TaskWithList[]): Metrics {
	const today = localToday();
	let open = 0;
	let completed = 0;

	const perList = new Map<string, CountPair>();
	const prio: Record<string, CountPair> = {
		High: { open: 0, completed: 0 },
		Normal: { open: 0, completed: 0 },
		Low: { open: 0, completed: 0 },
	};
	const buckets = { "1–7 days": 0, "8–30 days": 0, "31+ days": 0 };
	const weeks = new Map<string, { created: number; completed: number }>();

	for (const { task, listName } of items) {
		const done = task.status === "completed";
		if (done) completed++;
		else open++;

		const pl = perList.get(listName) ?? { open: 0, completed: 0 };
		if (done) pl.completed++;
		else pl.open++;
		perList.set(listName, pl);

		const pk = task.importance === "high" ? "High" : task.importance === "low" ? "Low" : "Normal";
		if (done) prio[pk].completed++;
		else prio[pk].open++;

		const due = graphDateOnly(task.dueDateTime);
		if (!done && due && due < today) {
			const age = daysBetween(due, today);
			if (age <= 7) buckets["1–7 days"]++;
			else if (age <= 30) buckets["8–30 days"]++;
			else buckets["31+ days"]++;
		}

		if (task.createdDateTime) {
			const w = isoWeek(task.createdDateTime);
			if (w) {
				const e = weeks.get(w) ?? { created: 0, completed: 0 };
				e.created++;
				weeks.set(w, e);
			}
		}
		if (done && task.completedDateTime?.dateTime) {
			const w = isoWeek(task.completedDateTime.dateTime);
			if (w) {
				const e = weeks.get(w) ?? { created: 0, completed: 0 };
				e.completed++;
				weeks.set(w, e);
			}
		}
	}

	const total = open + completed;
	const throughput = [...weeks.entries()]
		.sort((a, b) => (a[0] < b[0] ? -1 : 1))
		.slice(-8)
		.map(([week, v]) => ({ week, created: v.created, completed: v.completed }));

	return {
		total,
		open,
		completed,
		completionRate: total ? completed / total : 0,
		perList: [...perList.entries()]
			.map(([name, v]) => ({ name, open: v.open, completed: v.completed }))
			.sort((a, b) => b.open + b.completed - (a.open + a.completed)),
		perPriority: Object.entries(prio).map(([label, v]) => ({
			label,
			open: v.open,
			completed: v.completed,
		})),
		overdueBuckets: Object.entries(buckets).map(([label, count]) => ({ label, count })),
		throughput,
	};
}
