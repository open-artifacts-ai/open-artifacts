//! When to ask the web for changes. A [`PollSchedule`] per folder, run on one
//! `oa-folder-poll` thread that only says which folder is due: the caller syncs it.

use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const POLL_INTERVAL: Duration = Duration::from_secs(30);
/// The longest wait between tries while an instance cannot be reached.
pub const MAX_BACKOFF: Duration = Duration::from_secs(5 * 60);

/// How a sync went, as far as the network is concerned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reach {
    Reached,
    /// Offline, a server error or a missing sign-in: wait longer before the next try.
    Unreachable,
    /// Nothing was asked of the instance.
    Local,
}

struct Slot {
    origin: String,
    failures: u32,
    due: Instant,
}

/// Time is passed in, so it is tested without waiting.
pub struct PollSchedule {
    interval: Duration,
    max: Duration,
    slots: BTreeMap<String, Slot>,
}

impl PollSchedule {
    pub fn new(interval: Duration, max: Duration) -> Self {
        Self {
            interval,
            max,
            slots: BTreeMap::new(),
        }
    }

    fn delay(&self, failures: u32) -> Duration {
        self.interval
            .saturating_mul(1u32.checked_shl(failures).unwrap_or(u32::MAX))
            .min(self.max.max(self.interval))
    }

    /// Replaces the polled set with these `(folder id, instance origin)` pairs. A folder
    /// already in it keeps its timing.
    pub fn set(&mut self, folders: Vec<(String, String)>, now: Instant) {
        let mut next = BTreeMap::new();
        for (id, origin) in folders {
            let slot = self.slots.remove(&id).unwrap_or(Slot {
                origin: String::new(),
                failures: 0,
                due: now + self.interval,
            });
            next.insert(id, Slot { origin, ..slot });
        }
        self.slots = next;
    }

    /// The folders due now, each scheduled again so a lost result never stops its polling.
    pub fn take_due(&mut self, now: Instant) -> Vec<String> {
        let mut due = Vec::new();
        let delays: Vec<(String, Duration)> = self
            .slots
            .iter()
            .filter(|(_, slot)| slot.due <= now)
            .map(|(id, slot)| (id.clone(), self.delay(slot.failures)))
            .collect();
        for (id, delay) in delays {
            if let Some(slot) = self.slots.get_mut(&id) {
                slot.due = now + delay;
                due.push(id);
            }
        }
        due
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.slots.values().map(|slot| slot.due).min()
    }

    /// A sync of `id` ended. Reaching an instance also brings back the other folders that
    /// were waiting out a failure on it.
    pub fn finished(&mut self, id: &str, reach: Reach, now: Instant) {
        let Some(slot) = self.slots.get(id) else {
            return;
        };
        let (origin, failures) = (slot.origin.clone(), slot.failures);
        let failures = match reach {
            Reach::Unreachable => failures.saturating_add(1),
            Reach::Reached => 0,
            Reach::Local => failures,
        };
        if reach == Reach::Reached {
            for (other, slot) in &mut self.slots {
                if other != id && slot.origin == origin && slot.failures > 0 {
                    slot.failures = 0;
                    slot.due = now;
                }
            }
        }
        let delay = self.delay(failures);
        if let Some(slot) = self.slots.get_mut(id) {
            slot.failures = failures;
            slot.due = now + delay;
        }
    }

    /// Forgets the backoff: the caller is syncing `id` itself.
    pub fn reset(&mut self, id: &str, now: Instant) {
        let due = now + self.interval;
        if let Some(slot) = self.slots.get_mut(id) {
            slot.failures = 0;
            slot.due = due;
        }
    }

    /// Makes `id` due at once.
    pub fn nudge(&mut self, id: &str, now: Instant) {
        if let Some(slot) = self.slots.get_mut(id) {
            slot.failures = 0;
            slot.due = now;
        }
    }
}

struct State {
    stop: bool,
    schedule: PollSchedule,
}

struct Shared {
    state: Mutex<State>,
    wake: Condvar,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Dropping it wakes the thread and joins it.
pub struct FolderPoller {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl FolderPoller {
    /// `due` runs on the poll thread and must not block. `None` if it could not start.
    pub fn spawn(
        interval: Duration,
        max: Duration,
        due: impl Fn(String) + Send + 'static,
    ) -> Option<Self> {
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                stop: false,
                schedule: PollSchedule::new(interval, max),
            }),
            wake: Condvar::new(),
        });
        let inner = Arc::clone(&shared);
        let thread = std::thread::Builder::new()
            .name("oa-folder-poll".into())
            .spawn(move || run(&inner, &due))
            .ok()?;
        Some(Self {
            shared,
            thread: Some(thread),
        })
    }

    fn change(&self, change: impl FnOnce(&mut PollSchedule, Instant)) {
        change(&mut self.shared.lock().schedule, Instant::now());
        self.shared.wake.notify_one();
    }

    pub fn set(&self, folders: Vec<(String, String)>) {
        self.change(|s, now| s.set(folders, now));
    }

    pub fn finished(&self, id: &str, reach: Reach) {
        self.change(|s, now| s.finished(id, reach, now));
    }

    pub fn reset(&self, id: &str) {
        self.change(|s, now| s.reset(id, now));
    }

    pub fn nudge(&self, id: &str) {
        self.change(|s, now| s.nudge(id, now));
    }
}

impl Drop for FolderPoller {
    fn drop(&mut self) {
        self.shared.lock().stop = true;
        self.shared.wake.notify_one();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run(shared: &Shared, due: &dyn Fn(String)) {
    let mut state = shared.lock();
    while !state.stop {
        let now = Instant::now();
        let ready = state.schedule.take_due(now);
        if !ready.is_empty() {
            drop(state);
            ready.into_iter().for_each(due);
            state = shared.lock();
            continue;
        }
        state = match state.schedule.next_deadline() {
            Some(at) => {
                shared
                    .wake
                    .wait_timeout(state, at.saturating_duration_since(now))
                    .unwrap_or_else(PoisonError::into_inner)
                    .0
            }
            None => shared
                .wake
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner),
        };
    }
}
