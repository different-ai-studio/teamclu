-- Open-read / specified-write for knowledge and document-library prefixes.
--
-- Existing rows stay enforcement = 'visibility': a grant is who may see and
-- modify, and everyone else is not sent the directory. That is unchanged.
--
-- enforcement = 'writers' is the third shape: everyone may read (the manifest
-- and download still deliver the bytes), and only the grant list may upload,
-- modify, or delete. Write control is not confidentiality. Content stays
-- plaintext on the server. Stopping a write does not recall copies already
-- on a device.
--
-- amuxc_path_acl_grants.permissions (default 'a:m:d') is now read. A visibility
-- grant without an add/modify/delete bit can still see the prefix and cannot
-- write it. Every row created before this migration has the default, so those
-- grants keep read and write.
--
-- amuxc_access_log.reason records why a write was refused. Null on allows and
-- on rows written before this column existed.

ALTER TABLE amux.amuxc_path_acl
    ADD COLUMN enforcement text DEFAULT 'visibility' NOT NULL;

ALTER TABLE amux.amuxc_path_acl
    ADD CONSTRAINT amuxc_path_acl_enforcement_check
    CHECK (enforcement IN ('visibility', 'writers'));

COMMENT ON COLUMN amux.amuxc_path_acl.enforcement IS
  'visibility: grants may see and modify; everyone else is not sent the prefix. writers: everyone may read; grants are who may upload, modify, or delete. Existing rows stay visibility.';

ALTER TABLE amux.amuxc_access_log
    ADD COLUMN reason text;

COMMENT ON COLUMN amux.amuxc_access_log.reason IS
  'Why a write was refused. write_denied: the caller can read the prefix but the server will not distribute their change. visibility_denied: the caller is not sent the prefix. Null on allows and on older rows.';
