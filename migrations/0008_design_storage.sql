-- Projects are normal Drive files. A new version keeps the file id and share token.
ALTER TABLE files ADD COLUMN design_id TEXT;
ALTER TABLE files ADD COLUMN design_version TEXT;
CREATE UNIQUE INDEX files_design_idx ON files (user_id, design_id) WHERE design_id IS NOT NULL;

-- Keep incomplete uploads out of file listings, downloads and quota accounting.
-- Only the publication transaction can replace the current file and its chunks.
CREATE TABLE design_upload_chunks (
	user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	version TEXT NOT NULL,
	chunk_index INTEGER NOT NULL,
	data BLOB NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, version, chunk_index)
);
CREATE INDEX design_upload_expiry_idx ON design_upload_chunks (created_at);
