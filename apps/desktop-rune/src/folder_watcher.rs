//! Watches the roots of active synced folders on one `oa-folder-watch` thread and reports,
//! debounced, which folder changed. It never reads or writes a file: the caller rescans.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel, sync_channel};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

/// `DEFAULT_WATCH_DEBOUNCE_MS` in `packages/local-sync`.
pub const DEBOUNCE: Duration = Duration::from_millis(250);
/// A file written without pause is still scanned this often.
pub const MAX_DELAY: Duration = Duration::from_secs(5);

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
    Roots(
        Vec<(String, PathBuf)>,
        Option<std::sync::mpsc::SyncSender<usize>>,
    ),
    Changed(notify::Result<Event>),
    Stop,
}

/// Dropping it stops watching and joins the thread.
pub struct FolderWatcher {
    messages: Sender<Message>,
    thread: Option<JoinHandle<()>>,
}

impl FolderWatcher {
    /// `changed` runs on the watcher thread. `None` if the OS watcher could not start.
    pub fn spawn(changed: impl Fn(String) + Send + 'static) -> Option<Self> {
        let (messages, queue) = channel();
        let events = messages.clone();
        // Links are never followed: nothing outside a root is watched.
        let watcher = RecommendedWatcher::new(
            move |event| {
                let _ = events.send(Message::Changed(event));
            },
            Config::default().with_follow_symlinks(false),
        )
        .ok()?;
        let thread = std::thread::Builder::new()
            .name("oa-folder-watch".into())
            .spawn(move || run(watcher, &queue, &changed))
            .ok()?;
        Some(Self {
            messages,
            thread: Some(thread),
        })
    }

    /// Replaces the watched set with these `(folder id, root)` pairs.
    pub fn watch(&self, roots: Vec<(String, PathBuf)>) {
        let _ = self.messages.send(Message::Roots(roots, None));
    }

    /// [`Self::watch`], then waits until it is in effect. Returns how many roots are watched.
    pub fn watch_and_wait(
        &self,
        roots: Vec<(String, PathBuf)>,
        timeout: Duration,
    ) -> Option<usize> {
        let (done, wait) = sync_channel(1);
        self.messages.send(Message::Roots(roots, Some(done))).ok()?;
        wait.recv_timeout(timeout).ok()
    }
}

impl Drop for FolderWatcher {
    fn drop(&mut self) {
        let _ = self.messages.send(Message::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run(mut watcher: RecommendedWatcher, queue: &Receiver<Message>, changed: &dyn Fn(String)) {
    let mut roots: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut debounce = Debouncer::new(DEBOUNCE, MAX_DELAY);
    loop {
        let message = match debounce.next_deadline() {
            Some(at) => queue.recv_timeout(at.saturating_duration_since(Instant::now())),
            None => queue.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        match message {
            Ok(Message::Roots(next, done)) => {
                let next: BTreeMap<String, PathBuf> = next.into_iter().collect();
                roots.retain(|id, root| {
                    let keep = next.get(id) == Some(root) && root.is_dir();
                    if !keep {
                        let _ = watcher.unwatch(root);
                    }
                    keep
                });
                debounce.forget(|id| next.contains_key(id));
                for (id, root) in next {
                    // A root that cannot be watched now is tried again on the next call.
                    if !roots.contains_key(&id)
                        && watcher.watch(&root, RecursiveMode::Recursive).is_ok()
                    {
                        roots.insert(id, root);
                    }
                }
                if let Some(done) = done {
                    let _ = done.send(roots.len());
                }
            }
            Ok(Message::Changed(event)) => {
                let now = Instant::now();
                match event {
                    // Reading a file (our own scan) is not a change.
                    Ok(event) if matches!(event.kind, EventKind::Access(_)) => {}
                    Ok(event) => {
                        for (id, root) in &roots {
                            if event.need_rescan()
                                || event.paths.iter().any(|p| is_relevant(root, p))
                            {
                                debounce.push(id, now);
                            }
                        }
                    }
                    // Events may have been lost: look at everything.
                    Err(_) => roots.keys().for_each(|id| debounce.push(id, now)),
                }
            }
            Ok(Message::Stop) | Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }
        for id in debounce.take_due(Instant::now()) {
            changed(id);
        }
    }
}
