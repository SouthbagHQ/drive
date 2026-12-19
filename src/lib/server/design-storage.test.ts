import { describe, expect, test } from 'bun:test';
import { getDesign, listDesigns, putDesign, removeDesign } from './design-storage';
import { CHUNK_BYTES, MAX_FILES, QUOTA_BYTES, listFiles, renameFile, setShareToken } from './files';
import { adoptOfficePackages, loadOfficeSnapshot } from './office-storage';
import { fakeD1 } from './testing-d1';
import { getPhoto, listPhotos, putPhoto } from './design-photos';

const kevin = { sub: 'kevin', email: 'kevin@southbag.cc', name: 'Kevin' };
const alice = { sub: 'alice', email: 'alice@example.com', name: 'Alice' };

function project(size = 64, fill = 3) {
	const bytes = new Uint8Array(size).fill(fill);
	bytes.set(new TextEncoder().encode('SOUTHBAG'));
	bytes[8] = 1;
	bytes[9] = 4;
	return bytes;
}

describe('Design storage', () => {
	test('stores encrypted packages in the user’s ordinary Drive files and preserves links on update', async () => {
		const db = fakeD1();
		const large = project(CHUNK_BYTES + 90);
		expect(await putDesign(db, kevin, 'floor_3', 'Floor / 3', large)).toEqual({ ok: true });
		const [file] = await listFiles(db, kevin.sub);
		expect(file).toMatchObject({
			name: 'Floor _ 3.southbagdesign', size: large.length, content_type: 'application/vnd.southbag.design'
		});
		expect(await listDesigns(db, kevin)).toEqual([
			{ id: 'floor_3', name: 'Floor _ 3', updated: file.created_at }
		]);
		expect(await getDesign(db, kevin, 'floor_3')).toEqual(large);
		await setShareToken(db, kevin.sub, file.id, 'link');
		const small = project();
		expect(await putDesign(db, kevin, 'floor_3', 'The Pile.southbagdesign', small)).toEqual({ ok: true });
		expect(await listFiles(db, kevin.sub)).toMatchObject([{
			id: file.id, share_token: 'link', name: 'The Pile.southbagdesign', size: small.length
		}]);
		expect(await getDesign(db, kevin, 'floor_3')).toEqual(small);
		expect(await db.prepare('SELECT COUNT(*) AS n FROM file_chunks').first()).toEqual({ n: 1 });
		expect(await db.prepare('SELECT COUNT(*) AS n FROM design_upload_chunks').first()).toEqual({ n: 0 });
	});

	test('permits equal ids across accounts, with reads and deletes isolated', async () => {
		const db = fakeD1();
		await putDesign(db, kevin, 'same', 'A', project());
		expect(await getDesign(db, alice, 'same')).toBeNull();
		expect(await listDesigns(db, alice)).toEqual([]);
		await putDesign(db, alice, 'same', 'B', project(99));
		expect(await getDesign(db, kevin, 'same')).toEqual(project());
		await removeDesign(db, kevin, 'same');
		expect(await getDesign(db, kevin, 'same')).toBeNull();
		expect(await getDesign(db, alice, 'same')).toEqual(project(99));
		await db.prepare('DELETE FROM files WHERE user_id = ?').bind(alice.sub).run();
		expect(await listDesigns(db, alice)).toEqual([]);
		expect(await db.prepare('SELECT COUNT(*) AS n FROM file_chunks').first()).toEqual({ n: 0 });
	});

	test('rejects invalid ids, plaintext, wrong magic, version, kind, truncated or oversize envelopes', async () => {
		const db = fakeD1();
		const invalid = { ok: false, reason: 'invalid' };
		for (const id of ['', '../other', 'A'.repeat(129)]) {
			expect(await putDesign(db, kevin, id, 'A', project())).toEqual(invalid);
		}
		const bad = [new Uint8Array(64), project(38), project(13 * CHUNK_BYTES + 1)];
		for (const i of [0, 8, 9]) {
			const bytes = project();
			bytes[i] = 2;
			bad.push(bytes);
		}
		for (const bytes of bad) expect(await putDesign(db, kevin, 'p', 'A', bytes)).toEqual(invalid);
		expect(await listFiles(db, kevin.sub)).toEqual([]);
	});

	test('round-trips the largest package without a single oversized database blob', async () => {
		const db = fakeD1();
		const bytes = project(13 * 1024 * 1024);
		bytes[bytes.length - 1] = 105;
		expect(await putDesign(db, kevin, 'p', 'A', bytes)).toEqual({ ok: true });
		expect(await getDesign(db, kevin, 'p')).toEqual(bytes);
	});

	test('counts non-Design data against quota and excludes only the current file when replacing', async () => {
		const db = fakeD1();
		await putDesign(db, kevin, 'p', 'A', project());
		await db.prepare("INSERT INTO files (id,user_id,name,size,r2_key,created_at) VALUES ('big',?,'big',?,'big',0)")
			.bind(kevin.sub, QUOTA_BYTES - 64).run();
		expect(await putDesign(db, kevin, 'p', 'B', project(64, 6))).toEqual({ ok: true });
		expect(await putDesign(db, kevin, 'p', 'C', project(65))).toEqual({ ok: false, reason: 'storage_full' });
		expect(await getDesign(db, kevin, 'p')).toEqual(project(64, 6));
		expect((await listDesigns(db, kevin))[0].name).toBe('B');
		expect(await db.prepare('SELECT COUNT(*) AS n FROM design_upload_chunks').first()).toEqual({ n: 0 });
	});

	test('honors the file-count cap even with zero-byte ordinary files', async () => {
		const db = fakeD1();
		await putDesign(db, kevin, 'p', 'A', project());
		await db.prepare(
			`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < ?)
			 INSERT INTO files (id,user_id,name,size,r2_key,created_at) SELECT n,?,n,0,n,0 FROM ids`
		).bind(MAX_FILES - 1, kevin.sub).run();
		expect(await putDesign(db, kevin, 'q', 'B', project())).toEqual({ ok: false, reason: 'storage_full' });
		expect(await putDesign(db, kevin, 'p', 'B', project(80))).toEqual({ ok: true });
	});

	test('a failed chunk publication rolls the entire update back', async () => {
		const db = fakeD1();
		await putDesign(db, kevin, 'p', 'Old', project());
		await db.exec(`CREATE TRIGGER test_failure BEFORE INSERT ON file_chunks WHEN NEW.chunk_index = 1
			BEGIN SELECT RAISE(ABORT, 'test chunk failure'); END;`);
		expect(await putDesign(db, kevin, 'p', 'New', project(CHUNK_BYTES + 1))).toEqual({
			ok: false, reason: 'storage_error'
		});
		expect((await listDesigns(db, kevin))[0].name).toBe('Old');
		expect(await getDesign(db, kevin, 'p')).toEqual(project());
		expect(await db.prepare('SELECT COUNT(*) AS n FROM design_upload_chunks').first()).toEqual({ n: 0 });
	});

	test('renaming a Design file cannot cause Office to adopt it', async () => {
		const db = fakeD1();
		await putDesign(db, kevin, 'p', 'A', project());
		const [file] = await listFiles(db, kevin.sub);
		await renameFile(db, kevin.sub, file.id, 'A.southbagdocs');
		expect((await loadOfficeSnapshot(db, kevin)).packages).toEqual([]);
		expect((await adoptOfficePackages(db, kevin, [{
			driveFileId: file.id, officeId: 'p', modified: 'now'
		}])).adopted).toEqual([]);
	});
});

describe('Design photo library', () => {
	test('a first-time user can upload, list and retrieve a private image without creating a project', async () => {
		const db = fakeD1();
		const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
		const saved = await putPhoto(db, kevin, 'My/Pile.svg', 'image/svg+xml', bytes);
		if (!saved.ok) throw new Error(saved.reason);
		expect(saved.name).toBe('My_Pile.svg');
		expect(await listPhotos(db, kevin)).toEqual([{ id: saved.id, name: saved.name }]);
		expect(await getPhoto(db, kevin, saved.id)).toEqual({ type: 'image/svg+xml', bytes });
		expect(await listDesigns(db, kevin)).toEqual([]);
		expect(await listPhotos(db, alice)).toEqual([]);
		expect(await getPhoto(db, alice, saved.id)).toBeNull();
		expect((await listFiles(db, kevin.sub))[0]).toMatchObject({
			id: saved.id, name: saved.name, content_type: 'image/svg+xml', size: bytes.length
		});
	});

	test('includes ordinary Drive images and hides unsupported, empty and oversized files even by id', async () => {
		const db = fakeD1();
		await putDesign(db, kevin, 'p', 'Design', project());
		const [design] = await listFiles(db, kevin.sub);
		expect(await getPhoto(db, kevin, design.id)).toBeNull();
		for (const [id, type, size] of [
			['a', 'image/jpeg', 20], ['b', 'IMAGE/PNG', 20], ['c', 'image/webp', 20],
			['d', 'image/avif', 20], ['e', 'image/gif', 20], ['f', 'image/svg+xml; charset=UTF-8', 20],
			['g', 'image/tiff', 20], ['h', 'image/webp', 8 * 1024 * 1024 + 1], ['i', 'image/png', 0]
		] as const) {
			await db.prepare('INSERT INTO files (id,user_id,name,size,content_type,r2_key,created_at) VALUES (?,?,?,?,?,?,0)')
				.bind(id, kevin.sub, id, size, type, id).run();
		}
		expect((await listPhotos(db, kevin)).map((file) => file.id).sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
		for (const id of ['g', 'h', 'i']) expect(await getPhoto(db, kevin, id)).toBeNull();
	});

	test('enforces type, byte limit, chunking and ordinary Drive quota', async () => {
		const db = fakeD1();
		const bytes = new Uint8Array(8 * 1024 * 1024).fill(42);
		const invalid = { ok: false, reason: 'invalid' };
		expect(await putPhoto(db, kevin, 'x.png', 'application/octet-stream', bytes)).toEqual(invalid);
		expect(await putPhoto(db, kevin, 'x.png', 'image/png', new Uint8Array())).toEqual(invalid);
		expect(await putPhoto(db, kevin, 'x.png', 'image/png', new Uint8Array(bytes.length + 1))).toEqual(invalid);
		const saved = await putPhoto(db, kevin, 'x.png', 'image/png', bytes);
		if (!saved.ok) throw new Error(saved.reason);
		expect((await getPhoto(db, kevin, saved.id))?.bytes).toEqual(bytes);
		await db.prepare("INSERT INTO files (id,user_id,name,size,r2_key,created_at) VALUES ('big',?,'big',?,'big',0)")
			.bind(kevin.sub, QUOTA_BYTES - bytes.length).run();
		expect(await putPhoto(db, kevin, 'more.png', 'image/png', project())).toEqual({ ok: false, reason: 'storage_full' });
		expect(await listPhotos(db, kevin)).toHaveLength(1);
	});
});
