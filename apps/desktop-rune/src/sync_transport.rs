//! The HTTPS folder uploader and the background worker that scans and uploads.
//!
//! The routes and bodies are those of `packages/local-sync/src/remote-client.ts`: a folder
//! under `/api/v1/folders`, pages under `/api/v1/artifacts`, larger or binary files through a
//! signed `/api/v1/uploads` PUT. A sync first pulls pages changed on the web; a file changed on
//! both sides keeps its local bytes and gets the web's as a conflict copy. Uploads are guarded
//! by `expectedVersion`. Markdown publishes as `markdown`, not as a live Doc.
//!
//! A live Doc is pulled as the `doc.md` of its latest saved version (the room saves after two
//! idle minutes); editing one needs its Yjs room, so local edits to it stay local. A
//! multi-file page is pulled into its own directory and is never pushed back.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use rune_http::{Client, ClientConfig, Method, Request};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;

use crate::auth::tls_http_client;
use crate::folder_sync::{
    ChangeSet, FileKind, FolderRecord, FolderScan, FolderUploader, RemoteFile, ScanDone, ScanJob,
    ScanLimits, SkipReason, SyncDone, SyncJob, UploadBatch, UploadError, classify_path,
    conflict_original, is_conflict_copy, is_inside, read_bounded, server_id_ok,
};
use crate::folder_write::{conflict_stamp, remove_unchanged, write_conflict_copy, write_file};
use crate::instances::now_millis;
use crate::origins::{NormalizeOriginOptions, normalize_instance_origin};

/// Larger content goes through `/api/v1/uploads` (`LIMITS.inlineBytes`).
const INLINE_BYTES: usize = 128 * 1024;
/// `LIMITS.fileBytes`, the server's upload cap.
const MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
/// A page of 100 artifacts, or a page's version history.
const MAX_LIST_BYTES: usize = 4 * 1024 * 1024;
const MAX_LIST_PAGES: usize = 200;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Above this many removed files nothing is archived, as in the Electron engine.
const MAX_ARCHIVES: usize = 5;
/// Room for one scan and one sync per folder.
const QUEUE_DEPTH: usize = 256;
const MAX_BUNDLE_FILES: usize = 256;
const MAX_BUNDLE_BYTES: u64 = 25 * 1024 * 1024;
const MAX_REJECTED: usize = 1024;
/// The file of a live Doc's version that holds its text (`DOC_ENTRY`).
const DOC_ENTRY: &str = "doc.md";
const TOO_LARGE: &str = "The instance sent a reply that is too large or invalid";

/// Page versions that can never be written, by id, version and title, so a poll does not
/// download them again. `None` is one that is silently not a local file.
type Rejected = Mutex<BTreeMap<(String, u64, String), Option<String>>>;

fn failed(message: impl Into<String>) -> UploadError {
    UploadError::Failed(message.into())
}

pub struct HttpsFolderUploader {
    allow_dev_http: bool,
    client: Client,
    rejected: Rejected,
}

/// One instance, signed in.
struct Session<'a> {
    client: &'a Client,
    origin: String,
    bearer: String,
    allow_dev_http: bool,
}

struct Reply {
    status: u16,
    body: Value,
}

impl Reply {
    fn text(&self, key: &str) -> Option<&str> {
        self.body[key].as_str().filter(|v| !v.is_empty())
    }

    fn error_code(&self) -> Option<&str> {
        self.body["error"]["code"].as_str()
    }

    fn ok(self, what: &str) -> Result<Self, UploadError> {
        if (200..300).contains(&self.status) {
            Ok(self)
        } else {
            Err(failed(format!("Could not {what} ({})", self.status)))
        }
    }
}

impl HttpsFolderUploader {
    pub fn new(allow_dev_http: bool) -> Self {
        Self {
            allow_dev_http,
            rejected: Mutex::default(),
            client: tls_http_client(
                ClientConfig::new()
                    .connect_timeout(Some(Duration::from_secs(5)))
                    .header_timeout(Some(REQUEST_TIMEOUT))
                    .timeout(Some(REQUEST_TIMEOUT)),
            ),
        }
    }
}

fn issued_id(reply: &Reply, key: &str) -> Result<String, UploadError> {
    reply
        .text(key)
        .filter(|id| server_id_ok(id))
        .map(str::to_owned)
        .ok_or_else(|| failed("The instance sent an unexpected reply"))
}

impl Session<'_> {
    /// The status and at most `limit` body bytes. Redirects are refused, never followed.
    fn receive(&self, request: Request, limit: usize) -> Result<(u16, Vec<u8>), UploadError> {
        let response = self
            .client
            .send(&request.timeout(REQUEST_TIMEOUT))
            .map_err(|_| UploadError::Offline)?;
        let status = response.status();
        match status {
            300..=399 => return Err(failed("Refused an unexpected redirect")),
            401 => return Err(UploadError::AuthRequired),
            408 | 429 | 500..=599 => return Err(UploadError::Offline),
            _ => {}
        }
        let bytes = response
            .read_to_end_limited(limit)
            // Too large or malformed is this request's problem, not the connection's.
            .map_err(|e| match e {
                rune_http::Error::InvalidResponse(_) => failed(TOO_LARGE),
                _ => UploadError::Offline,
            })?;
        Ok((status, bytes))
    }

    fn send(&self, request: Request) -> Result<Reply, UploadError> {
        let (status, bytes) = self.receive(request, MAX_RESPONSE_BYTES)?;
        Ok(Reply {
            status,
            body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        })
    }

    fn get(&self, url: &str, accept: &str, limit: usize) -> Result<(u16, Vec<u8>), UploadError> {
        self.receive(
            Request::new(Method::Get, url)
                .header("Authorization", self.bearer.as_str())
                .header("Accept", accept),
            limit,
        )
    }

    fn call(&self, method: Method, path: &str, body: Option<Value>) -> Result<Reply, UploadError> {
        let mut request = Request::new(method, format!("{}{path}", self.origin))
            .header("Authorization", self.bearer.as_str())
            .header("Accept", "application/json");
        if let Some(body) = body {
            request = request
                .header("Content-Type", "application/json")
                .body(body.to_string().into_bytes());
        }
        self.send(request)
    }

    /// PUTs bytes to the signed URL, which carries its own authorization: no bearer is sent.
    fn put(&self, url: &str, content_type: &str, bytes: Vec<u8>) -> Result<(), UploadError> {
        let refused = || failed("Refused an unsafe upload address");
        let base = Url::parse(&self.origin).map_err(|_| refused())?;
        let target = base.join(url).map_err(|_| refused())?;
        let same_dev_origin = self.allow_dev_http && target.origin() == base.origin();
        if !target.username().is_empty()
            || target.password().is_some()
            || (target.scheme() != "https" && !same_dev_origin)
        {
            return Err(refused());
        }
        self.send(
            Request::new(Method::Put, target.to_string())
                .header("Content-Type", content_type)
                .body(bytes),
        )?
        .ok("upload the file")
        .map(drop)
    }

    /// A name collision is never permission to adopt an existing folder.
    fn create_folder(&self, name: &str) -> Result<String, UploadError> {
        for n in 1..=20 {
            let suffix = if n == 1 {
                String::new()
            } else {
                format!(" ({n})")
            };
            let candidate: String = name
                .chars()
                .take(120 - suffix.len())
                .chain(suffix.chars())
                .collect();
            let reply = self.call(
                Method::Post,
                "/api/v1/folders",
                Some(json!({ "name": candidate })),
            )?;
            if reply.status == 409 && reply.error_code() == Some("folder_name_taken") {
                continue;
            }
            return issued_id(&reply.ok("create the workspace folder")?, "id");
        }
        Err(failed("Rename this folder and try again"))
    }

    /// Publishes one file: a new page, or a new version of `existing`. A title is only sent
    /// for a new page or a renamed file, so it never undoes a rename made on the web.
    fn publish(
        &self,
        folder_id: &str,
        path: &str,
        kind: FileKind,
        bytes: Vec<u8>,
        existing: Option<&RemoteFile>,
        renamed: bool,
    ) -> Result<RemoteFile, UploadError> {
        let format = match kind {
            FileKind::Doc => "markdown",
            FileKind::Html => "html",
            FileKind::Pdf => "pdf",
            FileKind::Image => "image",
            FileKind::Docx | FileKind::Text => "code",
        };
        let refused = || failed("Refused an unexpected page id");
        if existing.is_some_and(|remote| !server_id_ok(&remote.artifact_id)) {
            return Err(refused());
        }
        let mut payload = match existing {
            Some(remote) => json!({ "expectedVersion": remote.version }),
            None => json!({
                "title": title(path), "visibility": "private", "folderId": folder_id,
            }),
        };
        payload["format"] = json!(format);
        if renamed {
            payload["title"] = json!(title(path));
        }
        let binary = matches!(kind, FileKind::Pdf | FileKind::Docx | FileKind::Image);
        let text = (!binary && bytes.len() <= INLINE_BYTES)
            .then(|| std::str::from_utf8(&bytes).ok())
            .flatten();
        if let Some(text) = text {
            payload["content"] = json!(text);
        } else {
            let name = path.rsplit('/').next().unwrap_or(path);
            let content_type = content_type(kind, name);
            let mut reserve = json!({
                "path": name, "contentType": content_type, "size": bytes.len(),
                "sha256": hex(&Sha256::digest(&bytes)),
            });
            if let Some(remote) = existing {
                reserve["artifactId"] = json!(remote.artifact_id);
            }
            let upload = self
                .call(Method::Post, "/api/v1/uploads", Some(reserve))?
                .ok("start the upload")?;
            let upload_id = issued_id(&upload, "uploadId")?;
            let url = upload
                .text("url")
                .ok_or_else(|| failed("The instance sent an unexpected reply"))?;
            self.put(url, content_type, bytes)?;
            if existing.is_none()
                && let Some(reserved) = upload.text("artifactId")
            {
                if !server_id_ok(reserved) {
                    return Err(refused());
                }
                payload["id"] = json!(reserved);
            }
            payload["entry"] = json!(name);
            payload["files"] = json!({ name: { "uploadId": upload_id } });
        }
        let route = match existing {
            Some(remote) => format!("/api/v1/artifacts/{}/versions", remote.artifact_id),
            None => "/api/v1/artifacts".to_owned(),
        };
        let reply = self.call(Method::Post, &route, Some(payload))?;
        if reply.error_code() == Some("use_edit_doc") {
            return Err(failed(format!(
                "{path} is a live Doc. Edit it in Open Artifacts; your copy stays on this \
                 computer."
            )));
        }
        if reply.status == 409 {
            return Err(failed(format!(
                "{path} changed in Open Artifacts. Your copy stays on this computer."
            )));
        }
        let reply = reply.ok(&format!("publish {path}"))?;
        Ok(RemoteFile {
            artifact_id: match existing {
                Some(remote) => remote.artifact_id.clone(),
                None => issued_id(&reply, "id")?,
            },
            version: reply.body["version"].as_u64().unwrap_or(1),
            bundle: None,
            is_doc: false,
        })
    }

    /// Soft delete: the page can be restored in Open Artifacts.
    fn archive(&self, artifact_id: &str) -> Result<(), UploadError> {
        if !server_id_ok(artifact_id) {
            return Err(failed("Refused an unexpected page id"));
        }
        let reply = self.call(
            Method::Delete,
            &format!("/api/v1/artifacts/{artifact_id}"),
            None,
        )?;
        if reply.status == 404 {
            return Ok(());
        }
        reply.ok("archive the page").map(drop)
    }
}

fn title(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((stem, ext))
            if (ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
                && !stem.trim().is_empty() =>
        {
            stem.trim().to_owned()
        }
        _ => name.to_owned(),
    }
}

fn content_type(kind: FileKind, name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    match kind {
        FileKind::Doc => "text/markdown; charset=utf-8",
        FileKind::Html => "text/html; charset=utf-8",
        FileKind::Pdf => "application/pdf",
        FileKind::Docx => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        FileKind::Image => match lower.rsplit_once('.').map(|(_, e)| e) {
            Some("png") => "image/png",
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("webp") => "image/webp",
            Some("gif") => "image/gif",
            Some("svg") => "image/svg+xml",
            _ => "application/octet-stream",
        },
        FileKind::Text => "text/plain; charset=utf-8",
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl HttpsFolderUploader {
    fn session(
        &self,
        folder: &FolderRecord,
        batch: &UploadBatch,
    ) -> Result<Session<'_>, UploadError> {
        let origin = normalize_instance_origin(
            &folder.instance_origin,
            NormalizeOriginOptions {
                allow_dev_http: self.allow_dev_http,
            },
        )
        .map_err(|_| failed("This instance address is not secure"))?;
        let token = batch.token.as_ref().ok_or(UploadError::AuthRequired)?;
        Ok(Session {
            client: &self.client,
            origin,
            bearer: format!("Bearer {}", token.expose()),
            allow_dev_http: self.allow_dev_http,
        })
    }
}

impl FolderUploader for HttpsFolderUploader {
    fn pull(
        &self,
        folder: &FolderRecord,
        scan: &FolderScan,
        batch: &mut UploadBatch,
    ) -> Result<(), UploadError> {
        // Nothing has been published from this folder yet.
        let Some(folder_id) = batch.remote_folder_id.clone() else {
            return Ok(());
        };
        if !server_id_ok(&folder_id) {
            return Err(failed("Refused an unexpected folder id"));
        }
        let session = self.session(folder, batch)?;
        Pull {
            session: &session,
            folder,
            scan,
            batch,
            rejected: &self.rejected,
            first: None,
        }
        .run(&folder_id)
    }

    fn upload(
        &self,
        folder: &FolderRecord,
        changes: &ChangeSet,
        batch: &mut UploadBatch,
    ) -> Result<(), UploadError> {
        let session = self.session(folder, batch)?;
        let stopped = |batch: &UploadBatch| {
            if batch.cancelled() {
                Err(failed("Sync stopped"))
            } else {
                Ok(())
            }
        };
        // A problem with one file is reported after the others have gone.
        let mut first: Option<UploadError> = None;
        let mut keep = |result: Result<(), UploadError>| match result {
            Err(e @ (UploadError::Offline | UploadError::AuthRequired)) => Err(e),
            Err(e) => {
                first.get_or_insert(e);
                Ok(())
            }
            Ok(()) => Ok(()),
        };

        let mut deleted: Vec<&String> = changes.deleted.iter().collect();
        let upserts: Vec<&String> = changes.added.iter().chain(&changes.modified).collect();

        // A moved file (same content, one candidate) keeps its page.
        let moves: BTreeMap<&String, (&String, &RemoteFile)> = deleted
            .iter()
            .filter_map(|old| {
                let hash = folder.baseline.get(*old)?;
                let remote = folder.remote_files.get(*old)?;
                let mut same = changes
                    .added
                    .iter()
                    .filter(|new| batch.scanned.get(*new) == Some(hash));
                let new = same.next()?;
                same.next().is_none().then_some((new, (*old, remote)))
            })
            .collect();
        deleted.retain(|old| !moves.values().any(|(moved, _)| moved == old));

        for path in upserts {
            stopped(batch)?;
            // Skipped since the last upload (now a symlink, too large, ...): nothing to send.
            if !batch.scanned.contains_key(path) {
                batch.ack(path, None, None);
                continue;
            }
            let full = folder.root_path.join(path);
            // The same caps as the scan: the file may have grown since.
            let file = classify_path(path).ok().and_then(|kind| {
                let limit = match kind {
                    FileKind::Doc => ScanLimits::default().max_doc_bytes,
                    _ => MAX_FILE_BYTES,
                };
                let meta = std::fs::symlink_metadata(&full).ok()?;
                let bytes = read_bounded(Some(&folder.root_path), &full, &meta, limit)?;
                Some((bytes, kind))
            });
            let Some((bytes, kind)) = file else {
                keep(Err(failed(format!("Could not read {path}"))))?;
                continue;
            };
            let folder_id = match batch.remote_folder_id.clone() {
                Some(id) => id,
                None => {
                    let id = session.create_folder(&folder.display_name)?;
                    batch.remote_folder_id = Some(id.clone());
                    id
                }
            };
            let hash = hex(&Sha256::digest(&bytes));
            let moved = moves.get(path);
            let existing = moved
                .map(|(_, remote)| *remote)
                .or_else(|| folder.remote_files.get(path));
            match session.publish(&folder_id, path, kind, bytes, existing, moved.is_some()) {
                Ok(remote) => {
                    batch.ack(path, Some(hash), Some(remote));
                    if let Some((old, _)) = moved {
                        batch.ack(old, None, None);
                    }
                }
                Err(e) => keep(Err(e))?,
            }
        }

        let emptied = batch.scanned.is_empty() && folder.baseline.len() >= 2;
        if deleted.len() > MAX_ARCHIVES || (emptied && !deleted.is_empty()) {
            keep(Err(failed(format!(
                "{} files were removed here. Their pages were kept. Restore the files, or \
                 delete the pages in Open Artifacts.",
                deleted.len()
            ))))?;
        } else {
            for path in deleted {
                stopped(batch)?;
                match folder.remote_files.get(path) {
                    Some(remote) => match session.archive(&remote.artifact_id) {
                        Ok(()) => batch.ack(path, None, None),
                        Err(e) => keep(Err(e))?,
                    },
                    None => batch.ack(path, None, None),
                }
            }
        }
        first.map_or(Ok(()), Err)
    }
}

/// One row of the workspace folder listing.
struct Page {
    id: String,
    title: String,
    format: String,
    version: u64,
}

impl Page {
    fn key(&self) -> (String, u64, String) {
        (self.id.clone(), self.version, self.title.clone())
    }
}

/// The current version of a page.
struct Version {
    entry: String,
    /// Path and declared size of each stored file.
    files: Vec<(Option<String>, Option<u64>)>,
}

/// A downloaded file.
struct Content {
    bytes: Vec<u8>,
    hash: String,
}

impl Content {
    fn new(bytes: Vec<u8>) -> Self {
        let hash = hex(&Sha256::digest(&bytes));
        Self { bytes, hash }
    }
}

/// The local path a page not seen before is written to; `None` if it cannot be a local file.
fn new_path(page: &Page) -> Option<String> {
    let title = page.title.trim();
    let lower = title.to_lowercase();
    let path = match page.format.as_str() {
        "markdown" | "doc" if !(lower.ends_with(".md") || lower.ends_with(".markdown")) => {
            format!("{title}.md")
        }
        "markdown" | "doc" | "html" | "pdf" | "image" | "code" => title.to_owned(),
        _ => return None,
    };
    (classify_path(&path).is_ok() && !is_conflict_copy(&path)).then_some(path)
}

/// The directory a multi-file page is written into.
fn bundle_dir(title: &str) -> Option<String> {
    let title = title.trim();
    let stem = match title.rsplit_once('.') {
        Some((stem, ext))
            if ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm") =>
        {
            stem.trim()
        }
        _ => title,
    };
    (!stem.contains('/') && classify_path(&format!("{stem}/index.html")).is_ok())
        .then(|| stem.to_owned())
}

/// The paths of one page already in the folder.
type Members<'a> = Vec<(&'a String, &'a RemoteFile)>;

/// The three-way reconciliation of one folder: baseline, disk and web.
struct Pull<'a> {
    session: &'a Session<'a>,
    folder: &'a FolderRecord,
    scan: &'a FolderScan,
    batch: &'a mut UploadBatch,
    rejected: &'a Rejected,
    /// A problem with one file, reported after the others have been handled.
    first: Option<UploadError>,
}

impl Pull<'_> {
    fn run(mut self, folder_id: &str) -> Result<(), UploadError> {
        let Some(mut pages) = self.list(folder_id)? else {
            return Ok(());
        };
        pages.sort_by(|a, b| a.id.cmp(&b.id));
        let folder = self.folder;
        let mut bound: BTreeMap<&str, Members<'_>> = BTreeMap::new();
        for (path, remote) in &folder.remote_files {
            bound
                .entry(remote.artifact_id.as_str())
                .or_default()
                .push((path, remote));
        }
        // Paths and bundle directories that already belong to a page.
        let mut claimed: BTreeSet<String> = folder.remote_files.keys().cloned().collect();
        // Nothing else is written inside a bundle's directory.
        let mut roots: BTreeSet<String> = folder
            .remote_files
            .values()
            .filter_map(|r| r.bundle.clone())
            .collect();
        claimed.extend(roots.iter().cloned());
        for page in &pages {
            self.check_stopped()?;
            let members = bound.get(page.id.as_str());
            if members.is_some_and(|m| m.iter().all(|(_, r)| r.version == page.version)) {
                continue;
            }
            if let Some(known) = self.rejection(page) {
                if let Some(message) = known {
                    self.keep(failed(message))?;
                }
                continue;
            }
            let result = match members {
                Some(members) => self.changed(page, members),
                None => self.discover(page, &mut claimed, &mut roots),
            };
            if let Err(error) = result {
                self.keep(error)?;
            }
        }
        let listed: BTreeSet<&str> = pages.iter().map(|p| p.id.as_str()).collect();
        self.removed(&bound, &listed)?;
        self.first.map_or(Ok(()), Err)
    }

    fn rejection(&self, page: &Page) -> Option<Option<String>> {
        self.rejected
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&page.key())
            .cloned()
    }

    /// Remembers that this version can never be written.
    fn reject(&self, page: &Page, message: Option<String>) {
        let mut rejected = self.rejected.lock().unwrap_or_else(PoisonError::into_inner);
        if rejected.len() >= MAX_REJECTED {
            rejected.clear();
        }
        rejected.insert(page.key(), message);
    }

    fn refuse(&self, page: &Page, message: String) -> UploadError {
        self.reject(page, Some(message.clone()));
        failed(message)
    }

    /// A page already in the folder has a new version.
    fn changed(&mut self, page: &Page, members: &Members<'_>) -> Result<(), UploadError> {
        let bundle = members.iter().find_map(|(_, r)| r.bundle.as_deref());
        if let Some(root) = bundle {
            let version = self.version(page)?;
            return self.bundle(page, root, &version, members);
        }
        let Some((path, _)) = members.first() else {
            return Ok(());
        };
        let version = self.version(page)?;
        // A file that became a multi-file page on the web stays as it is.
        if page.format != "doc" && version.files.len() > 1 {
            self.reject(page, None);
            return Ok(());
        }
        self.single(path, page, &version, true)
    }

    /// A page this folder has not seen.
    fn discover(
        &mut self,
        page: &Page,
        claimed: &mut BTreeSet<String>,
        roots: &mut BTreeSet<String>,
    ) -> Result<(), UploadError> {
        let inside =
            |path: &str, roots: &BTreeSet<String>| roots.iter().any(|root| is_inside(path, root));
        let path = new_path(page);
        if page.format == "doc" {
            let Some(path) = path.filter(|p| !inside(p, roots) && claimed.insert(p.clone())) else {
                return Ok(());
            };
            let version = self.version(page)?;
            return self.single(&path, page, &version, false);
        }
        if !matches!(
            page.format.as_str(),
            "markdown" | "html" | "pdf" | "image" | "code"
        ) {
            return Ok(());
        }
        let version = self.version(page)?;
        if version.files.len() > 1 {
            let Some(root) = bundle_dir(&page.title) else {
                self.reject(page, None);
                return Ok(());
            };
            if inside(&root, roots)
                || claimed.iter().any(|c| is_inside(c, &root))
                || !claimed.insert(root.clone())
            {
                return Ok(());
            }
            roots.insert(root.clone());
            return self.bundle(page, &root, &version, &Vec::new());
        }
        let Some(path) = path else {
            self.reject(page, None);
            return Ok(());
        };
        if inside(&path, roots) || !claimed.insert(path.clone()) {
            return Ok(());
        }
        self.single(&path, page, &version, false)
    }

    fn check_stopped(&self) -> Result<(), UploadError> {
        if self.batch.cancelled() {
            Err(failed("Sync stopped"))
        } else {
            Ok(())
        }
    }

    fn keep(&mut self, error: UploadError) -> Result<(), UploadError> {
        match error {
            UploadError::Offline | UploadError::AuthRequired => Err(error),
            error => {
                self.first.get_or_insert(error);
                Ok(())
            }
        }
    }

    /// Every page directly in the workspace folder, or `None` if the folder is not there (then
    /// nothing is pulled or removed).
    fn list(&self, folder_id: &str) -> Result<Option<Vec<Page>>, UploadError> {
        let bad = || failed("The instance sent an unexpected folder listing");
        let mut pages = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen = BTreeSet::new();
        for _ in 0..MAX_LIST_PAGES {
            let mut url = Url::parse(&format!("{}/api/v1/artifacts", self.session.origin))
                .map_err(|_| bad())?;
            url.query_pairs_mut()
                .append_pair("limit", "100")
                .append_pair("folderId", folder_id);
            if let Some(cursor) = &cursor {
                url.query_pairs_mut().append_pair("cursor", cursor);
            }
            let (status, bytes) =
                self.session
                    .get(url.as_str(), "application/json", MAX_LIST_BYTES)?;
            if status == 404 {
                return Ok(None);
            }
            if status != 200 {
                return Err(failed(format!("Could not list the folder ({status})")));
            }
            let body: Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
            for item in body["items"].as_array().ok_or_else(bad)? {
                let id = item["id"].as_str().filter(|id| server_id_ok(id));
                if !item["deletedAt"].is_null() {
                    continue;
                }
                pages.push(Page {
                    id: id.ok_or_else(bad)?.to_owned(),
                    title: item["title"].as_str().ok_or_else(bad)?.to_owned(),
                    format: item["format"].as_str().ok_or_else(bad)?.to_owned(),
                    version: item["currentVersion"].as_u64().ok_or_else(bad)?,
                });
            }
            match body["nextCursor"].as_str() {
                None if body["nextCursor"].is_null() => return Ok(Some(pages)),
                Some(next) if seen.insert(next.to_owned()) => cursor = Some(next.to_owned()),
                _ => return Err(bad()),
            }
        }
        Err(bad())
    }

    fn version(&self, page: &Page) -> Result<Version, UploadError> {
        let bad = || failed(format!("Could not download {}", page.title));
        let before = page.version.saturating_add(1);
        let (status, bytes) = self.session.get(
            &format!(
                "{}/api/v1/artifacts/{}/versions?before={before}",
                self.session.origin, page.id
            ),
            "application/json",
            MAX_LIST_BYTES,
        )?;
        let body: Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
        let version = body
            .as_array()
            .filter(|_| status == 200)
            .and_then(|list| {
                list.iter()
                    .find(|v| v["version"].as_u64() == Some(page.version))
            })
            .ok_or_else(bad)?;
        Ok(Version {
            entry: version["entry"].as_str().ok_or_else(bad)?.to_owned(),
            files: version["files"]
                .as_array()
                .map(|files| {
                    files
                        .iter()
                        .map(|f| (f["path"].as_str().map(str::to_owned), f["size"].as_u64()))
                        .collect()
                })
                .unwrap_or_default(),
        })
    }

    /// One stored file of the page's current version, at most `limit` bytes.
    fn download(
        &self,
        page: &Page,
        file: &str,
        name: &str,
        limit: u64,
    ) -> Result<Vec<u8>, UploadError> {
        let bad = || failed(format!("Could not download {name}"));
        let segments: Vec<&str> = file.split('/').collect();
        if segments.iter().any(|s| matches!(*s, "" | "." | ".."))
            || file.chars().any(|c| c == '\\' || c.is_control())
        {
            return Err(bad());
        }
        let mut url = Url::parse(&format!(
            "{}/api/v1/artifacts/{}/versions/{}/files",
            self.session.origin, page.id, page.version
        ))
        .map_err(|_| bad())?;
        url.path_segments_mut()
            .map_err(|()| bad())?
            .extend(segments);
        let limit = usize::try_from(limit).map_err(|_| bad())?;
        let (status, bytes) = self.session.get(url.as_str(), "*/*", limit)?;
        if status != 200 {
            return Err(bad());
        }
        Ok(bytes)
    }

    fn limit_of(kind: FileKind) -> u64 {
        match kind {
            FileKind::Doc => ScanLimits::default().max_doc_bytes,
            _ => MAX_FILE_BYTES,
        }
    }

    /// Applies a page that is one local file.
    fn single(
        &mut self,
        path: &str,
        page: &Page,
        version: &Version,
        known: bool,
    ) -> Result<(), UploadError> {
        // Something is there that the scan would not read: leave it alone.
        if self.scan.skipped_paths.contains(path) || self.scan.conflicts.contains(path) {
            return Ok(());
        }
        let kind = classify_path(path)
            .map_err(|_| failed(format!("Could not save {path} from the web")))?;
        let file = if page.format == "doc" {
            DOC_ENTRY
        } else {
            &version.entry
        };
        let bytes = match self.download(page, file, path, Self::limit_of(kind)) {
            Err(UploadError::Failed(message)) if message == TOO_LARGE => {
                return Err(self.refuse(page, message));
            }
            other => other?,
        };
        self.check_stopped()?;
        let content = Content::new(bytes);
        let base = self.folder.baseline.get(path).filter(|_| known);
        let baseline = self.apply(path, &content, base)?;
        let remote = RemoteFile {
            artifact_id: page.id.clone(),
            version: page.version,
            bundle: None,
            is_doc: page.format == "doc",
        };
        self.batch.ack(path, Some(baseline), Some(remote));
        Ok(())
    }

    /// Applies a multi-file page under `root`. Every file is checked and downloaded before
    /// any is written.
    fn bundle(
        &mut self,
        page: &Page,
        root: &str,
        version: &Version,
        members: &Members<'_>,
    ) -> Result<(), UploadError> {
        let title = &page.title;
        let unsafe_name = || format!("{title} has a file name that is not safe to save");
        let too_big = || format!("{title} is too large to save on this computer");
        let declared = version
            .files
            .iter()
            .fold(0u64, |sum, (_, size)| sum.saturating_add(size.unwrap_or(0)));
        if version.files.len() > MAX_BUNDLE_FILES || declared > MAX_BUNDLE_BYTES {
            return Err(self.refuse(page, too_big()));
        }
        let mut listed = BTreeSet::new();
        let mut plan = Vec::new();
        let mut left_out = None;
        for (file, _) in &version.files {
            let Some(file) = file else {
                return Err(self.refuse(page, unsafe_name()));
            };
            let path = format!("{root}/{file}");
            if !listed.insert(path.clone()) {
                return Err(self.refuse(page, unsafe_name()));
            }
            match classify_path(&path) {
                Ok(kind) if !is_conflict_copy(&path) => plan.push((file, path, kind)),
                Ok(_) | Err(SkipReason::PathTraversal | SkipReason::ReservedName) => {
                    return Err(self.refuse(page, unsafe_name()));
                }
                Err(_) => {
                    left_out.get_or_insert_with(|| file.clone());
                }
            }
        }
        let mut total = 0u64;
        let mut downloaded = Vec::new();
        for (file, path, kind) in plan {
            self.check_stopped()?;
            let limit = Self::limit_of(kind).min(MAX_BUNDLE_BYTES - total);
            let bytes = match self.download(page, file, &path, limit) {
                Err(UploadError::Failed(message)) if message == TOO_LARGE => {
                    return Err(self.refuse(page, too_big()));
                }
                other => other?,
            };
            total += bytes.len() as u64;
            downloaded.push((path, Content::new(bytes)));
        }
        self.check_stopped()?;
        let nothing_to_write = downloaded.is_empty();

        let held: BTreeSet<&String> = members.iter().map(|(path, _)| *path).collect();
        let mut failure = None;
        let mut applied = Vec::new();
        for (path, content) in downloaded {
            let base = self
                .folder
                .baseline
                .get(&path)
                .filter(|_| held.contains(&path));
            // Another page's file is never taken over.
            if self
                .folder
                .remote_files
                .get(&path)
                .is_some_and(|r| r.artifact_id != page.id)
            {
                continue;
            }
            // Something the scan would not read: left alone.
            if self.scan.skipped_paths.contains(&path) || self.scan.conflicts.contains(&path) {
                if let Some(base) = base {
                    applied.push((path, Some(base.clone())));
                }
                continue;
            }
            match self.apply(&path, &content, base) {
                Ok(baseline) => applied.push((path, Some(baseline))),
                Err(error) => {
                    failure.get_or_insert(error);
                }
            }
        }
        // Files the new version no longer has: only unedited ones are removed.
        for path in held.iter().filter(|p| !listed.contains(**p)) {
            match (self.scan.files.get(*path), self.folder.baseline.get(*path)) {
                (Some(local), Some(base)) if local == base => {
                    if remove_unchanged(&self.folder.root_path, path, base) {
                        applied.push(((*path).clone(), None));
                    }
                }
                (Some(_), Some(base)) => applied.push(((*path).clone(), Some(base.clone()))),
                _ => applied.push(((*path).clone(), None)),
            }
        }
        // A partly written bundle keeps its files bound and is tried again.
        let at = if failure.is_some() { 0 } else { page.version };
        for (path, baseline) in applied {
            let remote = baseline.as_ref().map(|_| RemoteFile {
                artifact_id: page.id.clone(),
                version: at,
                bundle: Some(root.to_owned()),
                is_doc: false,
            });
            self.batch.ack(&path, baseline, remote);
        }
        if let Some(error) = failure {
            return Err(error);
        }
        match left_out {
            Some(file) => {
                let message =
                    format!("{file} in {title} was not saved: that file type does not sync");
                if nothing_to_write {
                    self.reject(page, Some(message.clone()));
                }
                Err(failed(message))
            }
            None => Ok(()),
        }
    }

    /// Puts the web's content at `path` without losing a local edit, and returns the baseline
    /// to record.
    fn apply(
        &self,
        path: &str,
        content: &Content,
        base: Option<&String>,
    ) -> Result<String, UploadError> {
        let root = &self.folder.root_path;
        let local = self.scan.files.get(path);
        let refused = || failed(format!("Could not save {path} from the web"));
        let web_unchanged = base == Some(&content.hash);
        Ok(match local {
            Some(local) if *local == content.hash => content.hash.clone(),
            Some(local) if Some(local) == base => {
                if !write_file(root, path, &content.bytes, Some(local)) {
                    return Err(refused());
                }
                content.hash.clone()
            }
            // Only this side changed it (or deleted it): it stays pending.
            _ if web_unchanged => content.hash.clone(),
            // Changed on both sides: the local file stays, the web's goes beside it.
            Some(_) => {
                let copies = self
                    .scan
                    .conflicts
                    .iter()
                    .filter(|c| conflict_original(c).as_deref() == Some(path))
                    .cloned();
                write_conflict_copy(
                    root,
                    path,
                    &content.bytes,
                    &conflict_stamp(now_millis()),
                    copies,
                )
                .ok_or_else(refused)?;
                // The old baseline keeps the local edit pending until the copy is gone.
                base.cloned().unwrap_or_else(|| content.hash.clone())
            }
            // New, or deleted here but changed on the web since: the web wins.
            None => {
                if !write_file(root, path, &content.bytes, None) {
                    return Err(refused());
                }
                content.hash.clone()
            }
        })
    }

    /// Whether a page that left the listing was deleted, not just moved to another folder.
    fn is_trashed(&self, artifact_id: &str) -> Result<bool, UploadError> {
        if !server_id_ok(artifact_id) {
            return Err(failed("Refused an unexpected page id"));
        }
        let reply = self.session.call(
            Method::Get,
            &format!("/api/v1/artifacts/{artifact_id}"),
            None,
        )?;
        Ok(reply.status == 404 || (reply.status == 200 && !reply.body["deletedAt"].is_null()))
    }

    /// Removes the local files of a deleted page that were not edited here. An edited file
    /// stays and is published again as a new page.
    fn removed(
        &mut self,
        bound: &BTreeMap<&str, Members<'_>>,
        listed: &BTreeSet<&str>,
    ) -> Result<(), UploadError> {
        let missing: Vec<(&str, &Members<'_>)> = bound
            .iter()
            .filter(|(id, _)| !listed.contains(*id))
            .map(|(id, members)| (*id, members))
            .collect();
        // The same bound as for archiving: a mass removal is never applied unasked.
        if missing.len() > MAX_ARCHIVES || (listed.is_empty() && missing.len() >= 2) {
            return self.keep(failed(format!(
                "{} pages were removed on the web. Your files were kept.",
                missing.len()
            )));
        }
        for (id, members) in missing {
            self.check_stopped()?;
            let readable: Vec<&String> = members
                .iter()
                .map(|(path, _)| *path)
                .filter(|path| !self.scan.skipped_paths.contains(*path))
                .collect();
            if readable.is_empty() || !self.is_trashed(id)? {
                continue;
            }
            for path in readable {
                match (self.scan.files.get(path), self.folder.baseline.get(path)) {
                    (Some(local), Some(base)) if local == base => {
                        if remove_unchanged(&self.folder.root_path, path, base) {
                            self.batch.ack(path, None, None);
                        }
                    }
                    _ => self.batch.ack(path, None, None),
                }
            }
        }
        Ok(())
    }
}

pub enum FolderJob {
    Scan(ScanJob),
    Sync(Box<SyncJob>),
}

pub enum FolderDone {
    Scan(ScanDone),
    Sync(Box<SyncDone>),
}

/// One thread that runs folder jobs in order. Dropping it discards queued jobs and joins.
pub struct FolderWorker {
    jobs: Option<SyncSender<FolderJob>>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl FolderWorker {
    /// `deliver` runs on the worker thread. `None` if the thread could not start.
    pub fn spawn(
        uploader: Arc<dyn FolderUploader>,
        deliver: impl Fn(FolderDone) + Send + 'static,
    ) -> Option<Self> {
        let (jobs, queue) = sync_channel::<FolderJob>(QUEUE_DEPTH);
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = Arc::clone(&stop);
        let thread = std::thread::Builder::new()
            .name("oa-folder-sync".into())
            .spawn(move || {
                while let Ok(job) = queue.recv() {
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    deliver(match job {
                        FolderJob::Scan(job) => FolderDone::Scan(job.run()),
                        FolderJob::Sync(mut job) => {
                            job.stop_with(Arc::clone(&stopping));
                            FolderDone::Sync(Box::new(job.run(uploader.as_ref())))
                        }
                    });
                }
            })
            .ok()?;
        Some(Self {
            jobs: Some(jobs),
            stop,
            thread: Some(thread),
        })
    }

    /// Hands a job back if it cannot be queued, so the caller can run it itself.
    pub fn submit(&self, job: FolderJob) -> Result<(), FolderJob> {
        use std::sync::mpsc::TrySendError;
        let Some(jobs) = &self.jobs else {
            return Err(job);
        };
        jobs.try_send(job).map_err(|e| match e {
            TrySendError::Full(job) | TrySendError::Disconnected(job) => job,
        })
    }
}

impl Drop for FolderWorker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.jobs = None;
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
