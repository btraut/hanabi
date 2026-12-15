import { describe, expect, it, vi } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { claudeResetTime, waitForClaudeReset } from './claudeReset.js';

vi.mock('node:timers/promises', { spy: true });
const message =
	"Local Claude stopped: You've hit your 5-hour limit · resets 10:50am (America/Los_Angeles)";
const now = Date.parse('2026-12-10T18:09:00Z');

describe('Claude Pro reset handling', () => {
	it('submits the pending request once after the wait, including when the limit persists', async () => {
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const limit = new Error(message);
			for (const stillBlocked of [false, true]) {
				vi.mocked(sleep).mockResolvedValueOnce(undefined);
				const invoke = vi.fn<() => Promise<string>>().mockRejectedValueOnce(limit);
				if (stillBlocked) invoke.mockRejectedValueOnce(limit);
				else invoke.mockResolvedValueOnce('response');
				const result = waitForClaudeReset(invoke);
				if (stillBlocked)
					await expect(result).rejects.toThrow('still reports a limit after the scheduled retry');
				else await expect(result).resolves.toBe('response');
				expect(invoke).toHaveBeenCalledTimes(2);
				expect(sleep).toHaveBeenLastCalledWith(42 * 60_000, undefined, { signal: undefined });
			}
		} finally {
			clock.mockRestore();
			log.mockRestore();
		}
	});
	it('uses the reported timezone and waits a minute beyond the reset', () => {
		expect(claudeResetTime(message, now)).toBe(Date.parse('2026-12-10T18:51:00Z'));
		expect(
			claudeResetTime(message.replace('10:50am', '12am'), Date.parse('2026-12-11T06:50Z')),
		).toBe(Date.parse('2026-12-11T08:01Z'));
	});
	it('leaves unrecognized limits, zones and distant times to the caller', () => {
		for (const text of [
			'connection failed',
			message.replace('5-hour', 'weekly'),
			message.replace('America/Los_Angeles', 'unknown'),
			message.replace('10:50am', '10:50pm'),
		])
			expect(claudeResetTime(text, now)).toBeUndefined();
	});
	it('allows cancellation while suspended without contacting Claude again', async () => {
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const abort = new AbortController();
			const invoke = vi.fn().mockRejectedValue(new Error(message));
			const pending = waitForClaudeReset(invoke, abort.signal);
			await Promise.resolve();
			abort.abort();
			await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
			expect(invoke).toHaveBeenCalledTimes(1);
		} finally {
			clock.mockRestore();
			log.mockRestore();
		}
	});
});
