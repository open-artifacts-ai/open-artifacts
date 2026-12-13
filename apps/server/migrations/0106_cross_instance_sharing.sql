-- oa:non-additive
-- CREATE only. The classifier flags UPDATE inside the two trigger bodies.
-- oa:verify On a populated DB all four tables start empty. Only a new
-- explicit outbound grant can be revised or withdrawn by these triggers.
CREATE TABLE xshare_out (
 grant_id TEXT PRIMARY KEY NOT NULL, artifact TEXT NOT NULL,
 recipient TEXT NOT NULL, sender TEXT NOT NULL, rev INTEGER NOT NULL CHECK(rev>0),
 event TEXT NOT NULL CHECK(event IN ('grant','revoke')),
 accepted_origin TEXT, since_s INTEGER NOT NULL, next_s INTEGER NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX xshare_due ON xshare_out(next_s);
--> statement-breakpoint
CREATE INDEX xshare_source ON xshare_out(artifact,recipient);
--> statement-breakpoint
CREATE TABLE xshare_in (
 id TEXT PRIMARY KEY NOT NULL, uid TEXT NOT NULL, issuer TEXT NOT NULL,
 grant_id TEXT NOT NULL, artifact TEXT NOT NULL, recipient TEXT NOT NULL,
 sender TEXT, title TEXT NOT NULL, rev INTEGER NOT NULL CHECK(rev>0),
 role TEXT NOT NULL CHECK(role IN ('viewer','commenter','editor')),
 state TEXT NOT NULL CHECK(state IN ('pending','accepted','hidden','revoked')),
 updated_s INTEGER NOT NULL, UNIQUE(uid,issuer,grant_id)
);
--> statement-breakpoint
CREATE INDEX xshare_list ON xshare_in(uid,state,updated_s,id);
--> statement-breakpoint
CREATE TABLE xshare_policy (
 scope TEXT NOT NULL, kind TEXT NOT NULL
 CHECK(kind IN ('person','origin','domain')), subject TEXT NOT NULL,
 decision TEXT NOT NULL CHECK(decision IN ('trust','block','network')),
 PRIMARY KEY(scope,kind,subject,decision)
);
--> statement-breakpoint
CREATE TABLE xshare_seen (
 issuer TEXT NOT NULL, nonce TEXT NOT NULL, expires_s INTEGER NOT NULL,
 PRIMARY KEY(issuer,nonce)
);
--> statement-breakpoint
CREATE INDEX xshare_expiry ON xshare_seen(expires_s);
--> statement-breakpoint
-- Include bulk removals and role changes made while delivery is paused.
-- These cannot create a new destination or restore a terminal grant.
CREATE TRIGGER xshare_change AFTER UPDATE OF role,can_comment ON shares
WHEN old.role IS NOT new.role OR old.can_comment IS NOT new.can_comment
BEGIN
 UPDATE xshare_out SET rev=rev+1, next_s=0, attempts=0
 WHERE grant_id=old.share_id AND event='grant';
END;
--> statement-breakpoint
CREATE TRIGGER xshare_remove AFTER DELETE ON shares BEGIN
 UPDATE xshare_out SET event='revoke', rev=rev+1, next_s=0, attempts=0,
   accepted_origin=NULL WHERE grant_id=old.share_id AND event='grant';
END;
