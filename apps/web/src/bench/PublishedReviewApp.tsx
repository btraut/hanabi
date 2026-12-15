import { useEffect, useState } from 'react';
import type { BenchReviewSnapshot } from '@hanabi/shared';
import { GameReview } from './BenchReviewApp';
import './PublishedReviewApp.css';

type Game = NonNullable<BenchReviewSnapshot['game']>;
interface Entry {
	id: string;
	label: string;
	modelId: string;
	model: string;
	effort: string;
	category: string;
	trial: string;
	game: number;
	score: number;
	maxScore: number;
	url: string;
}
const labels: Record<string, string> = {
	'rules-only': 'Rules only',
	'shared-conventions': 'Shared conventions',
	'self-improvement': 'Self-improvement',
};

export default function PublishedReviewApp() {
	const [entries, setEntries] = useState<Entry[]>([]);
	const [loaded, setLoaded] = useState(false);
	const [selected, setSelected] = useState(new URLSearchParams(location.search).get('game') ?? '');
	const [model, setModel] = useState('all');
	const [category, setCategory] = useState('all');
	const [record, setRecord] = useState<Game | null>(null);
	const [error, setError] = useState('');
	useEffect(() => {
		const controller = new AbortController();
		void fetch('catalog.json', { signal: controller.signal })
			.then(async (response) => {
				if (!response.ok) throw new Error('Cannot load the game archive.');
				const data = (await response.json()) as { games: Entry[] };
				setEntries(data.games);
				setLoaded(true);
			})
			.catch((error) => {
				if (!controller.signal.aborted) setError(String(error));
			});
		return () => controller.abort();
	}, []);
	const visible = entries.filter(
		(entry) =>
			(model === 'all' || entry.modelId === model) &&
			(category === 'all' || entry.category === category),
	);
	const entry = visible.find((entry) => entry.id === selected) ?? visible[0];
	useEffect(() => {
		if (!entry) return;
		const controller = new AbortController();
		setError('');
		const url = new URL(location.href);
		url.searchParams.set('game', entry.id);
		history.replaceState(null, '', url);
		void fetch(entry.url, { signal: controller.signal })
			.then(async (response) => {
				if (!response.ok) throw new Error('Cannot load this game.');
				const data = (await response.json()) as { game: Game };
				if (!controller.signal.aborted) setRecord(data.game);
			})
			.catch((error) => {
				if (!controller.signal.aborted) setError(String(error));
			});
		return () => controller.abort();
	}, [entry]);
	const header = (
		<>
			<a href="./" className="archive-home">
				Games & data
			</a>
			<label>
				Model{' '}
				<select aria-label="Model" value={model} onChange={(event) => setModel(event.target.value)}>
					<option value="all">All models</option>
					{[...new Map(entries.map((entry) => [entry.modelId, entry])).values()].map((entry) => (
						<option key={entry.modelId} value={entry.modelId}>
							{entry.model} · {entry.effort}
						</option>
					))}
				</select>
			</label>
			<label>
				Condition{' '}
				<select
					aria-label="Condition"
					value={category}
					onChange={(event) => setCategory(event.target.value)}
				>
					<option value="all">All conditions</option>
					{Object.entries(labels).map(([id, label]) => (
						<option key={id} value={id}>
							{label}
						</option>
					))}
				</select>
			</label>
			<label>
				Game{' '}
				<select
					aria-label="Game"
					value={entry?.id ?? ''}
					onChange={(event) => setSelected(event.target.value)}
				>
					{visible.map((entry) => (
						<option key={entry.id} value={entry.id}>
							{entry.trial} · Game {entry.game} · {entry.score}/{entry.maxScore}
							{model === 'all' ? ` · ${entry.model}` : ''}
							{category === 'all' ? ` · ${labels[entry.category]}` : ''}
						</option>
					))}
				</select>
			</label>
			{entry && (
				<a href={entry.url} download>
					Download game
				</a>
			)}
			<a href="game-records.json.gz" download>
				Download all
			</a>
		</>
	);
	return (
		<div className="bench-review hanabi-game-surface published-review">
			{error && (
				<p role="alert" className="bench-banner">
					{error}
				</p>
			)}
			{record && record.id === entry?.id ? (
				<GameReview key={record.id} game={record} header={header} archived />
			) : (
				<div className="hanabi-review">
					<header className="hanabi-review-header">{header}</header>
					<p className="bench-empty">
						{!loaded
							? 'Loading archive…'
							: !entry
								? 'No games match these filters.'
								: 'Loading game…'}
					</p>
				</div>
			)}
		</div>
	);
}
