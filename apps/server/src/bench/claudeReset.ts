import { setTimeout as sleep } from 'node:timers/promises';

/** Claude Code reports its five-hour reset as a local wall-clock time with an IANA zone. */
export function claudeResetTime(message: string, now: number): number | undefined {
	const match =
		/You've hit your 5-hour limit\s*·\s*resets (1[0-2]|[1-9])(?::([0-5]\d))?\s*([ap])m\s*\(([\w/+_-]+)\)/i.exec(
			message,
		);
	if (!match) return;
	const hour = (Number(match[1]) % 12) + (match[3].toLowerCase() === 'p' ? 12 : 0);
	const target = `${String(hour).padStart(2, '0')}:${match[2] ?? '00'}`;
	let clock: Intl.DateTimeFormat;
	try {
		clock = new Intl.DateTimeFormat('en-GB', {
			timeZone: match[4],
			hour: '2-digit',
			minute: '2-digit',
			hourCycle: 'h23',
		});
	} catch {
		return;
	}
	// Searching by UTC minute also handles midnight and daylight-saving transitions.
	for (let minute = now - (now % 60_000); minute <= now + 5 * 3_600_000 + 60_000; minute += 60_000)
		if (clock.format(minute) === target) return Math.max(now, minute) + 60_000;
}

export async function waitForClaudeReset<T>(
	invoke: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	try {
		return await invoke();
	} catch (error) {
		const reset = error instanceof Error && claudeResetTime(error.message, Date.now());
		if (!reset) throw error;
		console.error(
			`Claude Pro usage limit reached. Holding this request until ${new Date(reset).toISOString()}.`,
		);
		await sleep(Math.max(0, reset - Date.now()), undefined, { signal });
		try {
			return await invoke();
		} catch (retryError) {
			if (retryError instanceof Error && /You've hit your .+ limit\b/i.test(retryError.message)) {
				throw new Error(
					`Claude Pro still reports a limit after the scheduled retry. ${retryError.message}`,
					{ cause: retryError },
				);
			}
			throw retryError;
		}
	}
}
