// Design's photo library is the user's existing set of ordinary Drive images.
// Inserting an image on the canvas is separate from uploading it here.
import type { DesignUser } from './design-storage';
import {
	fileBody,
	getFile,
	listFiles,
	sanitizeFileName,
	storeRequestBodyAsFile,
	type FileRow
} from './files';

const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/svg+xml']);

function photoType(contentType: string): string {
	return contentType.split(';', 1)[0].trim().toLowerCase();
}

function isPhoto(row: FileRow): boolean {
	return row.size > 0 && row.size <= MAX_PHOTO_BYTES && TYPES.has(photoType(row.content_type));
}

export async function listPhotos(db: D1Database, user: DesignUser) {
	const files = await listFiles(db, user.sub);
	return files.filter(isPhoto).map(({ id, name }) => ({ id, name }));
}

export async function getPhoto(db: D1Database, user: DesignUser, id: string) {
	if (typeof id !== 'string' || !id) return null;
	const row = await getFile(db, user.sub, id);
	if (!row || !isPhoto(row)) return null;
	const bytes = new Uint8Array(await new Response(fileBody(db, row.id, row.size)).arrayBuffer());
	return { type: photoType(row.content_type), bytes };
}

type PhotoSaveResult =
	| { ok: true; id: string; name: string }
	| { ok: false; reason: 'storage_full' | 'invalid' | 'storage_error' };

export async function putPhoto(
	db: D1Database, user: DesignUser, name: string, type: string, bytes: Uint8Array
): Promise<PhotoSaveResult> {
	if (
		typeof name !== 'string' || !name.trim() ||
		typeof type !== 'string' || !TYPES.has(photoType(type)) ||
		!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_PHOTO_BYTES
	) return { ok: false, reason: 'invalid' };

	try {
		// A photo may be the first file that this Identity user has ever saved.
		await db.prepare('INSERT OR IGNORE INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)')
			.bind(user.sub, user.email, user.name, Date.now()).run();
		const saved = await storeRequestBodyAsFile(db, {
			userId: user.sub,
			name: sanitizeFileName(name),
			contentType: photoType(type),
			declaredLength: bytes.length,
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes);
					controller.close();
				}
			})
		});
		if (saved.ok) return { ok: true, id: saved.id, name: saved.name };
		return { ok: false, reason: saved.error === 'storage_full' ? 'storage_full' : 'storage_error' };
	} catch (error) {
		console.error('Design photo upload failed:', error);
		return { ok: false, reason: 'storage_error' };
	}
}
