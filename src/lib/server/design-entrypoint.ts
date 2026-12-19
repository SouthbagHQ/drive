// Private Worker RPC binding. Design supplies the authenticated Identity user.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { guardStorageUser } from './identity';
import { listPhotos, getPhoto, putPhoto } from './design-photos';
import { getDesign, listDesigns, putDesign, removeDesign, type DesignUser } from './design-storage';

export class DesignStorage extends WorkerEntrypoint<App.Platform['env']> {
	/** A fresh, status-only guard for Design routes that don't read or write Drive. */
	async designStatus(sub: string): Promise<'active' | 'frozen' | 'unknown'> {
		const secret = this.env.IDENTITY_INTERNAL_SECRET;
		if (!secret || typeof sub !== 'string' || !sub.trim() || sub.length > 160) return 'unknown';
		try {
			const url = new URL('/api/internal/freeze', this.env.IDENTITY_ISSUER || 'https://identity.southbag.cc');
			url.searchParams.set('userId', sub);
			const response = await fetch(url, { headers: { authorization: `Bearer ${secret}`, 'cache-control': 'no-cache' } });
			if (!response.ok) return 'unknown';
			const answer = await response.json<{ frozen?: unknown }>();
			return typeof answer?.frozen === 'boolean' ? (answer.frozen ? 'frozen' : 'active') : 'unknown';
		} catch {
			return 'unknown';
		}
	}

	async list(user: DesignUser) {
		await guardStorageUser(this.env, user.sub);
		return listDesigns(this.env.DB, user);
	}

	async get(user: DesignUser, id: string) {
		await guardStorageUser(this.env, user.sub);
		return getDesign(this.env.DB, user, id);
	}

	async put(user: DesignUser, id: string, name: string, bytes: Uint8Array) {
		await guardStorageUser(this.env, user.sub);
		return putDesign(this.env.DB, user, id, name, bytes);
	}

	async remove(user: DesignUser, id: string) {
		await guardStorageUser(this.env, user.sub);
		return removeDesign(this.env.DB, user, id);
	}

	async listPhotos(user: DesignUser) {
		await guardStorageUser(this.env, user.sub);
		return listPhotos(this.env.DB, user);
	}

	async getPhoto(user: DesignUser, id: string) {
		await guardStorageUser(this.env, user.sub);
		return getPhoto(this.env.DB, user, id);
	}

	async putPhoto(user: DesignUser, name: string, type: string, bytes: Uint8Array) {
		await guardStorageUser(this.env, user.sub);
		return putPhoto(this.env.DB, user, name, type, bytes);
	}
}
