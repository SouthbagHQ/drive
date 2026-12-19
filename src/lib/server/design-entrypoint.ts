// Private Worker RPC binding. Design supplies the authenticated Identity user.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { guardStorageUser } from './identity';
import { getDesign, listDesigns, putDesign, removeDesign, type DesignUser } from './design-storage';

export class DesignStorage extends WorkerEntrypoint<App.Platform['env']> {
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
}
