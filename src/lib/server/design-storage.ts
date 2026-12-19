// Called exclusively by the Design service binding. Design encrypts the archive
// and authenticates it on open. No key or editable project JSON reaches Drive.
import { CHUNK_BYTES, MAX_FILES, QUOTA_BYTES, sanitizeFileName } from './files';

export interface DesignUser {
	sub: string;
	email: string;
	name: string;
}

export type DesignSaveResult =
	| { ok: true }
	| { ok: false; reason: 'invalid' | 'storage_full' | 'storage_error' };

const MIME = 'application/vnd.southbag.design';
const EXTENSION = '.southbagdesign';
const MAX_BYTES = 13 * 1024 * 1024;
const HEADER = new Uint8Array([...new TextEncoder().encode('SOUTHBAG'), 1, 4]);

function validPackage(bytes: Uint8Array): boolean {
	// The v1 header is followed by the 12-byte IV, ciphertext and 16-byte tag.
	return bytes instanceof Uint8Array && bytes.length > HEADER.length + 12 + 16 &&
		bytes.length <= MAX_BYTES && HEADER.every((byte, i) => bytes[i] === byte);
}

function validId(id: string): boolean {
	return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function fileName(name: string): string {
	const stem = name.trim().replace(/\.southbagdesign$/i, '').replace(/[. ]+$/, '');
	return sanitizeFileName((stem || 'Untitled') + EXTENSION);
}

export async function listDesigns(db: D1Database, user: DesignUser) {
	const { results } = await db
		.prepare(
			`SELECT design_id AS id, name, created_at AS updated FROM files
			 WHERE user_id = ? AND design_id IS NOT NULL AND content_type = ?
			 ORDER BY created_at DESC, design_id`
		)
		.bind(user.sub, MIME)
		.all<{ id: string; name: string; updated: number }>();
	return results.map((row) => ({ ...row, name: row.name.replace(/\.southbagdesign$/i, '') }));
}

export async function getDesign(db: D1Database, user: DesignUser, id: string): Promise<Uint8Array | null> {
	if (!validId(id)) return null;
	// A save can race a multi-chunk read. Pin the generation on every chunk
	// and retry a changed file once, so callers never get mixed ciphertext.
	for (let attempt = 0; attempt < 2; attempt++) {
		const file = await db
			.prepare(
				`SELECT id, size, design_version FROM files
				 WHERE user_id = ? AND design_id = ? AND content_type = ?`
			)
			.bind(user.sub, id, MIME)
			.first<{ id: string; size: number; design_version: string }>();
		if (!file) return null;
		if (file.size < 1 || file.size > MAX_BYTES) throw new Error('Invalid Design file size');
		const bytes = new Uint8Array(file.size);
		let offset = 0;
		while (offset < file.size) {
			const row = await db
				.prepare(
					`SELECT c.data FROM file_chunks c JOIN files f ON c.file_id = f.id
					 WHERE f.user_id = ? AND f.id = ? AND f.design_version = ? AND c.chunk_index = ?`
				)
				.bind(user.sub, file.id, file.design_version, offset / CHUNK_BYTES)
				.first<{ data: ArrayBuffer }>();
			if (!row) break;
			const chunk = new Uint8Array(row.data);
			if (chunk.length !== Math.min(file.size - offset, CHUNK_BYTES)) break;
			bytes.set(chunk, offset);
			offset += chunk.length;
		}
		if (offset === file.size && validPackage(bytes)) return bytes;
	}
	throw new Error('Could not read a complete Design package');
}

export async function putDesign(
	db: D1Database, user: DesignUser, id: string, name: string, bytes: Uint8Array
): Promise<DesignSaveResult> {
	if (!validId(id) || typeof name !== 'string' || !validPackage(bytes)) {
		return { ok: false, reason: 'invalid' };
	}
	const version = crypto.randomUUID();
	const clearUpload = db.prepare('DELETE FROM design_upload_chunks WHERE user_id = ? AND version = ?')
		.bind(user.sub, version);
	try {
		const started = Date.now();
		await db.batch([
			db.prepare('INSERT OR IGNORE INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)')
				.bind(user.sub, user.email, user.name, started),
			// Reap abandoned staging rows after a cancelled invocation.
			db.prepare('DELETE FROM design_upload_chunks WHERE created_at < ?').bind(started - 86_400_000)
		]);

		// Binding an entire 13 MiB archive as an array of SQL parameters at
		// once can exceed the Worker heap. Send one bounded chunk per call.
		for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
			const chunk = Uint8Array.from(bytes.subarray(offset, offset + CHUNK_BYTES));
			await db.prepare(
				`INSERT INTO design_upload_chunks (user_id, version, chunk_index, data, created_at)
				 VALUES (?, ?, ?, ?, ?)`
			).bind(user.sub, version, offset / CHUNK_BYTES, chunk.buffer, started).run();
		}

		// D1 executes this batch as one transaction. When quota blocks the
		// upsert the unique version cannot match, so the old chunks survive.
		const driveId = crypto.randomUUID();
		const [saved] = await db.batch([
			db.prepare(
				`INSERT INTO files (id, user_id, name, size, content_type, r2_key, created_at, design_id, design_version)
				 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
				 WHERE (SELECT COALESCE(SUM(size), 0) FROM files WHERE user_id = ? AND design_id IS NOT ?) + ? <= ?
				   AND (SELECT COUNT(*) FROM files WHERE user_id = ? AND design_id IS NOT ?) < ?
				   AND (SELECT SUM(length(data)) FROM design_upload_chunks WHERE user_id = ? AND version = ?) = ?
				 ON CONFLICT (user_id, design_id) WHERE design_id IS NOT NULL DO UPDATE SET
				   name = excluded.name, size = excluded.size, content_type = excluded.content_type,
				   created_at = excluded.created_at, design_version = excluded.design_version`
			).bind(
				driveId, user.sub, fileName(name), bytes.length, MIME, driveId, Date.now(), id, version,
				user.sub, id, bytes.length, QUOTA_BYTES, user.sub, id, MAX_FILES,
				user.sub, version, bytes.length
			),
			db.prepare(
				`DELETE FROM file_chunks WHERE file_id IN (
				   SELECT id FROM files WHERE user_id = ? AND design_id = ? AND design_version = ?
				 )`
			).bind(user.sub, id, version),
			db.prepare(
				`INSERT INTO file_chunks (file_id, chunk_index, data)
				 SELECT f.id, c.chunk_index, c.data FROM files f JOIN design_upload_chunks c
				   ON f.user_id = c.user_id AND f.design_version = c.version
				 WHERE f.user_id = ? AND f.design_id = ? AND f.design_version = ?`
			).bind(user.sub, id, version),
			clearUpload
		]);
		return saved.meta.changes ? { ok: true } : { ok: false, reason: 'storage_full' };
	} catch (error) {
		console.error('Design file write failed:', error);
		await clearUpload.run().catch(() => { /* Reaped on the next day's upload. */ });
		return { ok: false, reason: 'storage_error' };
	}
}

export async function removeDesign(db: D1Database, user: DesignUser, id: string): Promise<void> {
	if (!validId(id)) return;
	await db.prepare('DELETE FROM files WHERE user_id = ? AND design_id = ? AND content_type = ?')
		.bind(user.sub, id, MIME).run();
}
