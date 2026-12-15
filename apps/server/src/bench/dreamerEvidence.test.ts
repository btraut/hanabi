import { describe, expect, it } from 'vitest';
import { encodeDreamerEvidence } from './dreamerEvidence.js';

const version = {
	id: 1,
	parent: 0,
	iteration: 0,
	text: 'A clue touching a 4 and a 5 can have multiple effects. 🀄\n',
	explanation: 'Compare the recipient’s knowledge before choosing a clue.',
	hash: 'example',
};

describe('Dreamer history encoding', () => {
	it('sends ordinary sized history verbatim', () => {
		const evidence = { currentVersion: version, versions: [version], history: [] };
		expect(encodeDreamerEvidence(evidence)).toBe(JSON.stringify(evidence));
	});

	it('restores every original field from the encoded history, including failed and no-change reviews', () => {
		const large = { ...version, text: version.text.repeat(16_000) };
		const history = [
			{
				status: 'completed',
				dreamerResponse: {
					value: { changed: true, conventions: large.text, explanation: large.explanation },
					usage: { outputTokens: 123 },
				},
				playerLogs: ['literal reference-shaped data', { $ref: '/versions/0/text' }],
			},
			{
				status: 'completed',
				dreamerResponse: {
					value: { changed: false, conventions: null, explanation: 'Keep this version.' },
				},
			},
			{
				status: 'dreamer-failed',
				error: 'Malformed reply',
				dreamerResponse: {
					value: {
						conventions: large.text + '\n',
						explanation: { $ref: '/versions/0/explanation' },
						extra: true,
					},
				},
			},
			{ status: 'game-failed', transcript: null, dreamerResponse: null },
		];
		const evidence = {
			currentVersion: { ...large },
			versions: [large],
			history,
			summary: { games: 4 },
		};
		const original = structuredClone(evidence);
		const encoded = encodeDreamerEvidence(evidence);
		expect(Buffer.byteLength(encoded)).toBeLessThan(Buffer.byteLength(JSON.stringify(evidence)));
		const decoded = JSON.parse(encoded) as Record<string, unknown>;
		const { fields } = decoded.versionReferences as { fields: Record<string, string> };
		expect(fields).toEqual({
			'/currentVersion': '/versions/0',
			'/history/0/dreamerResponse/value/conventions': '/versions/0/text',
			'/history/0/dreamerResponse/value/explanation': '/versions/0/explanation',
		});
		delete decoded.versionReferences;
		const resolve = (parts: string[]) =>
			parts.reduce<unknown>((obj, part) => (obj as Record<string, unknown>)[part], decoded);
		for (const [destination, source] of Object.entries(fields)) {
			const parts = destination.slice(1).split('/');
			const key = parts.pop()!;
			const parent = resolve(parts) as Record<string, unknown>;
			expect(parent).not.toHaveProperty(key);
			parent[key] = resolve(source.slice(1).split('/'));
		}
		expect(decoded).toEqual(original);
		expect(evidence).toEqual(original);
	});

	it('keeps an independently supplied current version when its metadata differs', () => {
		const other = { ...version, explanation: 'A different review.' };
		const large = {
			currentVersion: other,
			versions: [version],
			history: [{ data: 'x'.repeat(700_001) }],
		};
		expect(JSON.parse(encodeDreamerEvidence(large))).toEqual(large);
	});
});
