//! Native notifications from each workspace's desktop feed (`desktop-feed.ts`,
//! `native-notification.ts`). Feed text and links are data: text is stripped and bounded, and a
//! link is followed only when it names that artifact on that workspace.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::Mutex;

use rune_notify::Notification;
use serde::Deserialize;
use url::Url;

/// `GET` route of the feed (`R.desktopFeed`).
pub const FEED_PATH: &str = "/api/v1/desktop/feed";
const MIN_GAP_MS: u64 = 10_000;
const MAX_SEEN: usize = 2048;
const MAX_ITEMS: usize = 256;
const MAX_CURSOR: usize = 1024;
const MAX_TITLE: usize = 128;
const MAX_BODY: usize = 240;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FeedKind {
    Ask,
    Reply,
    Mention,
}

#[derive(Debug, Deserialize)]
pub struct FeedItem {
    pub id: String,
    pub kind: FeedKind,
    pub artifact: FeedArtifact,
    pub actor: FeedActor,
    pub text: String,
    pub href: String,
}

#[derive(Debug, Deserialize)]
pub struct FeedArtifact {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Deserialize)]
pub struct FeedActor {
    pub name: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Interrupt {
    Mentions,
    #[default]
    Everything,
    None,
}

/// The user's notification preference, as the workspace reports it on each poll.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preference {
    pub interrupt: Interrupt,
    pub lock_screen_detail: bool,
}

#[derive(Debug, Deserialize)]
pub struct FeedCounts {
    pub asks: usize,
}

#[derive(Debug, Deserialize)]
pub struct Feed {
    pub notifications: Option<Preference>,
    pub items: Vec<FeedItem>,
    pub cursor: String,
    pub counts: FeedCounts,
}

pub fn parse_feed(body: &[u8]) -> Option<Feed> {
    let feed: Feed = serde_json::from_slice(body).ok()?;
    (feed.items.len() <= MAX_ITEMS && feed.cursor.len() <= MAX_CURSOR).then_some(feed)
}

fn is_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `href` resolved on `origin`, when it is `/a/<id>` or `/a/<id>/v/<n>` there.
pub fn artifact_url(origin: &str, id: &str, href: &str) -> Option<String> {
    if !is_token(id) {
        return None;
    }
    let base = Url::parse(origin).ok()?;
    let url = base.join(href).ok()?;
    if url.origin() != base.origin() || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let path: Vec<&str> = url.path().trim_end_matches('/').split('/').collect();
    let named = match path.as_slice() {
        ["", "a", artifact] => *artifact == id,
        ["", "a", artifact, "v", version] => {
            *artifact == id && version.parse::<u64>().is_ok_and(|v| v > 0)
        }
        _ => false,
    };
    named.then(|| url.into())
}

/// The artifact id of a workspace artifact link.
pub fn artifact_id(url: &str) -> Option<String> {
    let url = Url::parse(url).ok()?;
    let mut parts = url.path().split('/').skip(1);
    (parts.next()? == "a").then(|| parts.next().map(str::to_owned))?
}

/// Untrusted text as one bounded line without control or direction characters.
pub fn sanitize(raw: &str, max: usize) -> String {
    raw.chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .collect::<String>()
        .split(' ')
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max)
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Alert {
    pub instance_id: String,
    pub title: String,
    pub body: String,
    pub url: String,
}

fn text_of(item: &FeedItem, detail: bool) -> (String, String) {
    if !detail {
        let body = match item.kind {
            FeedKind::Ask => "New decision request",
            FeedKind::Mention => "New mention",
            FeedKind::Reply => "New reply",
        };
        return ("Open Artifacts".into(), body.into());
    }
    let actor = &item.actor.name;
    let page = &item.artifact.title;
    let (title, body) = match item.kind {
        FeedKind::Ask => (
            format!("{actor} needs your decision"),
            format!("{page}: {}", item.text),
        ),
        FeedKind::Reply => (format!("{actor} replied on {page}"), item.text.clone()),
        FeedKind::Mention => (
            format!("{actor} mentioned you on {page}"),
            item.text.clone(),
        ),
    };
    (sanitize(&title, MAX_TITLE), sanitize(&body, MAX_BODY))
}

#[derive(Default)]
struct Lane {
    cursor: Option<String>,
    asks: usize,
    seen: HashSet<String>,
    order: VecDeque<String>,
    posted_at: Option<u64>,
    /// Items the rate limit held back, and the newest of them.
    held: usize,
    newest: Option<Alert>,
}

/// Per-workspace feed memory: what was seen, and when something was last posted.
#[derive(Default)]
pub struct NotificationCenter {
    lanes: BTreeMap<String, Lane>,
}

impl NotificationCenter {
    pub fn cursor(&self, instance_id: &str) -> Option<&str> {
        self.lanes.get(instance_id)?.cursor.as_deref()
    }

    /// Open decisions across every workspace.
    pub fn pending_asks(&self) -> usize {
        self.lanes.values().map(|lane| lane.asks).sum()
    }

    pub fn forget(&mut self, instance_id: &str) {
        self.lanes.remove(instance_id);
    }

    /// Takes one poll result. Returns at most one alert: a burst is coalesced, and posts from
    /// one workspace are at least ten seconds apart. The first poll is silent.
    pub fn apply(
        &mut self,
        instance_id: &str,
        origin: &str,
        feed: Feed,
        now_ms: u64,
        looking_at_it: bool,
    ) -> Option<Alert> {
        let lane = self.lanes.entry(instance_id.to_owned()).or_default();
        let initial = lane.cursor.is_none();
        lane.cursor = Some(feed.cursor);
        lane.asks = feed.counts.asks;
        let preference = feed.notifications;
        let interrupt = preference.map(|p| p.interrupt).unwrap_or_default();
        let detail = preference.is_none_or(|p| p.lock_screen_detail);
        for item in feed.items {
            if !lane.seen.insert(item.id.clone()) {
                continue;
            }
            lane.order.push_back(item.id.clone());
            let muted = interrupt == Interrupt::None
                || (item.kind == FeedKind::Reply && interrupt == Interrupt::Mentions);
            if initial || muted {
                continue;
            }
            let Some(url) = artifact_url(origin, &item.artifact.id, &item.href) else {
                continue;
            };
            let (title, body) = text_of(&item, detail);
            lane.held += 1;
            lane.newest = Some(Alert {
                instance_id: instance_id.to_owned(),
                title,
                body,
                url,
            });
        }
        while lane.order.len() > MAX_SEEN {
            if let Some(old) = lane.order.pop_front() {
                lane.seen.remove(&old);
            }
        }
        if looking_at_it || interrupt == Interrupt::None {
            lane.held = 0;
            lane.newest = None;
            return None;
        }
        if lane
            .posted_at
            .is_some_and(|at| now_ms.saturating_sub(at) < MIN_GAP_MS)
        {
            return None;
        }
        let mut alert = lane.newest.take()?;
        if lane.held > 1 {
            alert.title = format!("{} new notifications", lane.held);
        }
        lane.held = 0;
        lane.posted_at = Some(now_ms);
        Some(alert)
    }
}

pub trait NotificationBackend: Send + Sync {
    fn post(&self, alert: &Alert);
}

/// Posts through `rune-notify`, which calls the OS notification service directly.
pub struct SystemNotifications;

impl NotificationBackend for SystemNotifications {
    fn post(&self, alert: &Alert) {
        let notification = Notification::new(
            format!("oa-feed-{}", alert.instance_id),
            alert.title.clone(),
        )
        .body(alert.body.clone())
        .info("instance", alert.instance_id.clone())
        .info("url", alert.url.clone());
        let _ = rune_notify::post(&notification);
    }
}

#[derive(Default)]
pub struct MemoryNotifications(Mutex<Vec<Alert>>);

impl MemoryNotifications {
    pub fn posted(&self) -> Vec<Alert> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

impl NotificationBackend for MemoryNotifications {
    fn post(&self, alert: &Alert) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(alert.clone());
    }
}
