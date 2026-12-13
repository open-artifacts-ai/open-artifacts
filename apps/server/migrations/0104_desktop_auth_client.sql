-- #4581: Which app is signing in through /auth/desktop/*: NULL or 'desktop'
-- (Open Artifacts Desktop) or 'ios' (the iPhone app). Carried from authorize
-- to the consent POST and the token exchange so the copy and the token label match.
ALTER TABLE desktop_auth_codes ADD COLUMN client TEXT;
