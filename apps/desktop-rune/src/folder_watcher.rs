//! Watches the roots of active synced folders on one `oa-folder-watch` thread and reports,
//! debounced, which folder changed. It never reads or writes a file: the caller rescans.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

/// `DEFAULT_WATCH_DEBOUNCE_MS` in `packages/local-sync`.
pub const DEBOUNCE: Duration = Duration::from_millis(250);
/// A file written without pause is still scanned this often.
pub const MAX_DELAY: Duration = Duration::from_secs(5);
/// Events held for the thread; past this, every folder is rescanned instead.
const QUEUE_DEPTH: usize = 1024;

/// Coalesces bursts per folder. Time is passed in, so it is tested without waiting.
pub struct Debouncer {
    quiet: Duration,
    max: Duration,
    /// Folder to (first, latest) unreported change.
    pending: BTreeMap<String, (Instant, Instant)>,
}

impl Debouncer {
    pub fn new(quiet: Duration, max: Duration) -> Self {
        Self {
            quiet,
            max,
            pending: BTreeMap::new(),
        }
    }

    pub fn push(&mut self, id: &str, now: Instant) {
        self.pending.entry(id.to_owned()).or_insert((now, now)).1 = now;
    }

    pub fn forget(&mut self, keep: impl Fn(&str) -> bool) {
        self.pending.retain(|id, _| keep(id));
    }

    fn due_at(&self, (first, last): (Instant, Instant)) -> Instant {
        (last + self.quiet).min(first + self.max)
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.pending.values().map(|t| self.due_at(*t)).min()
    }

    pub fn take_due(&mut self, now: Instant) -> Vec<String> {
        let due: Vec<String> = self
            .pending
            .iter()
            .filter(|(_, t)| self.due_at(**t) <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &due {
            self.pending.remove(id);
        }
        due
    }
}

/// Whether a change at `path` can matter to the folder at `root`: not inside a dot or
/// `node_modules` directory, and not a dotfile or a temp or lock file (ours included).
pub fn is_relevant(root: &Path, path: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(root) else {
        return false;
    };
    // FSEvents names the root itself for changes inside it (ignored ones too). It only
    // matters once the root is gone.
    if rel.as_os_str().is_empty() {
        return !root.is_dir();
    }
    let ignored = rel.components().any(|part| match part {
        Component::Normal(name) => {
            let name = name.to_string_lossy().to_lowercase();
            name.starts_with('.') || name == "node_modules"
        }
        _ => false,
    });
    let name = rel
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    !ignored
        && !name.starts_with("~$")
        && ![".tmp", ".swp", ".swo", ".crdownload", ".part"]
            .iter()
            .any(|ext| name.ends_with(ext))
}

enum Message {
    Changed(notify::Result<Event>),
    /// Something in [`Shared`] changed.
    Wake,
}

/// What must never be lost to a full queue.
#[derive(Default)]
struct Shared {
    stop: AtomicBool,
    overflow: AtomicBool,
    roots: Mutex<Request>,
}

#[derive(Default)]
struct Request {
    roots: Option<Vec<(String, PathBuf)>>,
    done: Vec<SyncSender<usize>>,
}

/// Queues without blocking: the OS watcher's thread must never wait on ours.
fn offer(messages: &SyncSender<Message>, shared: &Shared, message: Message) {
    if let Err(TrySendError::Full(Message::Changed(_))) = messages.try_send(message) {
        shared.overflow.store(true, Ordering::Release);
    }
}

/// Dropping it stops watching and joins the thread.
pub struct FolderWatcher {
    messages: SyncSender<Message>,
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl FolderWatcher {
    /// `changed` runs on the watcher thread. `None` if the OS watcher could not start.
    pub fn spawn(changed: impl Fn(String) + Send + 'static) -> Option<Self> {
        let (messages, queue) = sync_channel(QUEUE_DEPTH);
        let shared = Arc::new(Shared::default());
        let (events, seen) = (messages.clone(), Arc::clone(&shared));
        // Links are never followed: nothing outside a root is watched.
        let watcher = RecommendedWatcher::new(
            move |event| offer(&events, &seen, Message::Changed(event)),
            Config::default().with_follow_symlinks(false),
        )
        .ok()?;
        let state = Arc::clone(&shared);
        let thread = std::thread::Builder::new()
            .name("oa-folder-watch".into())
            .spawn(move || run(watcher, &queue, &state, &changed))
            .ok()?;
        Some(Self {
            messages,
            shared,
            thread: Some(thread),
        })
    }

    fn request(&self, roots: Vec<(String, PathBuf)>, done: Option<SyncSender<usize>>) {
        let mut request = self
            .shared
            .roots
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        request.roots = Some(roots);
        request.done.extend(done);
        drop(request);
        // A full queue means the thread is busy and will look anyway.
        offer(&self.messages, &self.shared, Message::Wake);
    }

    /// Replaces the watched set with these `(folder id, root)` pairs.
    pub fn watch(&self, roots: Vec<(String, PathBuf)>) {
        self.request(roots, None);
    }

    /// [`Self::watch`], then waits until it is in effect. Returns how many roots are watched.
    pub fn watch_and_wait(
        &self,
        roots: Vec<(String, PathBuf)>,
        timeout: Duration,
    ) -> Option<usize> {
        let (done, wait) = sync_channel(1);
        self.request(roots, Some(done));
        wait.recv_timeout(timeout).ok()
    }
}

impl Drop for FolderWatcher {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
        offer(&self.messages, &self.shared, Message::Wake);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[derive(Default)]
struct Watched {
    roots: BTreeMap<String, PathBuf>,
    /// Existing directories the OS refused: not walked again until they leave the set.
    refused: BTreeMap<String, PathBuf>,
}

impl Watched {
    fn replace(
        &mut self,
        watcher: &mut RecommendedWatcher,
        next: Vec<(String, PathBuf)>,
        stop: &AtomicBool,
    ) {
        let next: BTreeMap<String, PathBuf> = next.into_iter().collect();
        self.roots.retain(|id, root| {
            let keep = next.get(id) == Some(root) && root.is_dir();
            if !keep {
                let _ = watcher.unwatch(root);
            }
            keep
        });
        self.refused.retain(|id, root| next.get(id) == Some(root));
        for (id, root) in next {
            if stop.load(Ordering::Acquire) {
                return;
            }
            // A missing root is tried again on the next call.
            if self.roots.contains_key(&id) || self.refused.contains_key(&id) || !root.is_dir() {
                continue;
            }
            if watcher.watch(&root, RecursiveMode::Recursive).is_ok() {
                self.roots.insert(id, root);
            } else {
                // Drop whatever part of the tree was registered.
                let _ = watcher.unwatch(&root);
                self.refused.insert(id, root);
            }
        }
    }
}

fn run(
    mut watcher: RecommendedWatcher,
    queue: &Receiver<Message>,
    shared: &Shared,
    changed: &dyn Fn(String),
) {
    let mut watched = Watched::default();
    let mut debounce = Debouncer::new(DEBOUNCE, MAX_DELAY);
    while !shared.stop.load(Ordering::Acquire) {
        let request =
            std::mem::take(&mut *shared.roots.lock().unwrap_or_else(PoisonError::into_inner));
        if let Some(next) = request.roots {
            watched.replace(&mut watcher, next, &shared.stop);
            debounce.forget(|id| watched.roots.contains_key(id));
            for done in request.done {
                let _ = done.send(watched.roots.len());
            }
        }
        let now = Instant::now();
        // Events may have been lost: look at everything.
        if shared.overflow.swap(false, Ordering::AcqRel) {
            watched.roots.keys().for_each(|id| debounce.push(id, now));
        }
        for id in debounce.take_due(now) {
            changed(id);
        }
        let message = match debounce.next_deadline() {
            Some(at) => queue.recv_timeout(at.saturating_duration_since(Instant::now())),
            None => queue.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        match message {
            Ok(Message::Changed(event)) => {
                let now = Instant::now();
                match event {
                    // Reading a file (our own scan) is not a change.
                    Ok(event) if matches!(event.kind, EventKind::Access(_)) => {}
                    Ok(event) => {
                        for (id, root) in &watched.roots {
                            if event.need_rescan()
                                || event.paths.iter().any(|p| is_relevant(root, p))
                            {
                                debounce.push(id, now);
                            }
                        }
                    }
                    Err(_) => watched.roots.keys().for_each(|id| debounce.push(id, now)),
                }
            }
            Ok(Message::Wake) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}
