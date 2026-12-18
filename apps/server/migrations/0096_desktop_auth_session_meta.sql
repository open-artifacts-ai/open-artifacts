-- #4270: Carry the approving browser's interactive session metadata from
-- /auth/desktop/authorize to /auth/desktop/token so Desktop can establish a
-- matching web session cookie (__Host-oa_session / oa_session) in its
-- persist:oa-servers WebContentsView partition without injecting a Bearer PAT.
ALTER TABLE desktop_auth_codes ADD COLUMN session_meta TEXT;
