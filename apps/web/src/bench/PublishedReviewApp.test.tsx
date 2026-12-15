// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PublishedReviewApp from './PublishedReviewApp';
vi.mock('./BenchReviewApp', () => ({
	GameReview: ({
		game,
		header,
		archived,
	}: {
		game: { id: string };
		header: React.ReactNode;
		archived: boolean;
	}) => (
		<div>
			{header}
			<p>
				{game.id} {archived ? 'archived' : 'live'}
			</p>
		</div>
	),
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	container = document.createElement('div');
	document.body.append(container);
	root = createRoot(container);
	history.replaceState(null, '', '/games/');
});
afterEach(async () => {
	await act(async () => {
		root.unmount();
		await Promise.resolve();
	});
	container.remove();
	vi.restoreAllMocks();
});
const entries = [
	{
		id: 'a',
		label: 'A',
		modelId: 'a',
		model: 'A',
		effort: 'high',
		category: 'rules-only',
		trial: 'trial-01',
		game: 1,
		score: 20,
		maxScore: 25,
		url: 'records/a.json',
	},
	{
		id: 'b',
		label: 'B',
		modelId: 'b',
		model: 'B',
		effort: 'high',
		category: 'self-improvement',
		trial: 'trial-02',
		game: 10,
		score: 24,
		maxScore: 25,
		url: 'records/b.json',
	},
];
const response = (value: unknown) => new Response(JSON.stringify(value));
async function mount() {
	await act(async () => {
		await Promise.resolve();
		root.render(<PublishedReviewApp />);
	});
}
describe('Published game review', () => {
	it('opens linked games without local authentication, filters models, and exposes record downloads', async () => {
		history.replaceState(null, '', '/games/?game=b');
		const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			return Promise.resolve(
				url === 'catalog.json'
					? response({ games: entries })
					: response({ game: { id: url.includes('/b.') ? 'b' : 'a' } }),
			);
		});
		await mount();
		expect(container.textContent).toContain('b archived');
		expect(container.querySelector('a[download]')?.getAttribute('href')).toBe('records/b.json');
		const model = container.querySelector('select[aria-label="Model"]') as HTMLSelectElement;
		await act(async () => {
			await Promise.resolve();
			model.value = 'a';
			model.dispatchEvent(new Event('change', { bubbles: true }));
		});
		expect(container.textContent).toContain('a archived');
		expect(location.search).toBe('?game=a');
		expect(fetch.mock.calls.every(([, options]) => !options?.headers)).toBe(true);
		expect(fetch).toHaveBeenCalledTimes(3);
	});
	it('shows an empty state for filters with no recorded games', async () => {
		vi.spyOn(globalThis, 'fetch').mockImplementation((input) =>
			Promise.resolve(
				input === 'catalog.json' ? response({ games: entries }) : response({ game: { id: 'a' } }),
			),
		);
		await mount();
		const condition = container.querySelector(
			'select[aria-label="Condition"]',
		) as HTMLSelectElement;
		await act(async () => {
			await Promise.resolve();
			condition.value = 'shared-conventions';
			condition.dispatchEvent(new Event('change', { bubbles: true }));
		});
		expect(container.textContent).toContain('No games match these filters.');
		expect(container.textContent).not.toContain('Loading game');
	});
	it('reports loading failures without displaying stale game data', async () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
		await mount();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			'Cannot load the game archive',
		);
	});
});
