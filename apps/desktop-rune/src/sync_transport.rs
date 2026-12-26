//! The HTTPS folder uploader and the background worker that scans and uploads.
//!
//! The routes and bodies are those of `packages/local-sync/src/remote-client.ts`: a folder
//! under `/api/v1/folders`, pages under `/api/v1/artifacts`, larger or binary files through a
//! signed `/api/v1/uploads` PUT. This shell only pushes: a page edited on the web is reported
//! (`expectedVersion`), never overwritten. Markdown publishes as `markdown`, not as a live
//! Doc, because updating a Doc needs its Yjs room.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::thread::JoinHandle;
use std::time::Duration;

use rune_http::{Client, ClientConfig, Method, Request};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;

use crate::auth::tls_http_client;
use crate::folder_sync::{
    ChangeSet, FileKind, FolderRecord, FolderUploader, RemoteFile, ScanDone, ScanJob, ScanLimits,
    SyncDone, SyncJob, UploadBatch, UploadError, classify_path, read_bounded, server_id_ok,
};
use crate::origins::{NormalizeOriginOptions, normalize_instance_origin};

/// Larger content goes through `/api/v1/uploads` (`LIMITS.inlineBytes`).
const INLINE_BYTES: usize = 128 * 1024;
/// `LIMITS.fileBytes`, the server's upload cap.
const MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Above this many removed files nothing is archived, as in the Electron engine.
const MAX_ARCHIVES: usize = 5;
/// Room for one scan and one sync per folder.
const QUEUE_DEPTH: usize = 256;

fn failed(message: impl Into<String>) -> UploadError {
    UploadError::Failed(message.into())
}

pub struct HttpsFolderUploader {
    allow_dev_http: bool,
    client: Client,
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
    fn send(&self, request: Request) -> Result<Reply, UploadError> {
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
            .read_to_end_limited(MAX_RESPONSE_BYTES)
            .map_err(|_| UploadError::Offline)?;
        Ok(Reply {
            status,
            body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        })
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

impl FolderUploader for HttpsFolderUploader {
    fn upload(
        &self,
        folder: &FolderRecord,
        changes: &ChangeSet,
        batch: &mut UploadBatch,
    ) -> Result<(), UploadError> {
        let origin = normalize_instance_origin(
            &folder.instance_origin,
            NormalizeOriginOptions {
                allow_dev_http: self.allow_dev_http,
            },
        )
        .map_err(|_| failed("This instance address is not secure"))?;
        let token = batch.token.as_ref().ok_or(UploadError::AuthRequired)?;
        let session = Session {
            client: &self.client,
            origin,
            bearer: format!("Bearer {}", token.expose()),
            allow_dev_http: self.allow_dev_http,
        };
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
