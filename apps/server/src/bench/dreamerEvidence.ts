import { isDeepStrictEqual } from 'node:util';
import type { ConventionVersion } from './experiments.js';

interface DreamerEvidence extends Record<string, unknown> {
	currentVersion: ConventionVersion;
	versions: ConventionVersion[];
	history: unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Represent repeated version data with JSON Pointers when the full history is large. */
export function encodeDreamerEvidence(evidence: DreamerEvidence): string {
	const original = JSON.stringify(evidence);
	if (Buffer.byteLength(original) <= 700_000 || Object.hasOwn(evidence, 'versionReferences')) {
		return original;
	}

	const references: Record<string, string> = {};
	const compact: Record<string, unknown> = { ...evidence };
	const current = evidence.versions.findIndex((v) => isDeepStrictEqual(v, evidence.currentVersion));
	if (current >= 0) {
		references['/currentVersion'] = `/versions/${current}`;
		delete compact.currentVersion;
	}

	compact.history = evidence.history.map((entry, index) => {
		if (!isRecord(entry) || !isRecord(entry.dreamerResponse)) return entry;
		const response = entry.dreamerResponse;
		if (!isRecord(response.value)) return entry;
		const value = { ...response.value };
		for (const [field, versionField] of [
			['conventions', 'text'],
			['explanation', 'explanation'],
		] as const) {
			if (typeof value[field] !== 'string') continue;
			const match = evidence.versions.findIndex(
				(version) => version[versionField] === value[field],
			);
			if (match < 0) continue;
			references[`/history/${index}/dreamerResponse/value/${field}`] =
				`/versions/${match}/${versionField}`;
			delete value[field];
		}
		return { ...entry, dreamerResponse: { ...response, value } };
	});

	const encoded = JSON.stringify({
		versionReferences: {
			meaning:
				'Each key in fields is a JSON Pointer to an omitted duplicate field. Its value is a JSON Pointer to the full original value in this document. Read that value at both locations.',
			fields: references,
		},
		...compact,
	});
	return Buffer.byteLength(encoded) < Buffer.byteLength(original) ? encoded : original;
}
