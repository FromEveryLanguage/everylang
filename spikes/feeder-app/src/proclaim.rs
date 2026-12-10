//! The thin Proclaim source: copy what Proclaim says, interpret nothing.
//!
//! It re-reads every row of the current service order on each sync instead of tracking
//! revisions, so there is no revision cache and no wait for the DB to catch up with the API.
use std::{collections::BTreeMap, path::{Path, PathBuf}, time::Duration};

use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags, types::ValueRef};
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Serialize, PartialEq, Clone, Default)]
pub struct RawSnapshot {
    /// Responses exactly as Proclaim sent them; null when off air or unreachable.
    pub status: Value,
    pub presentation: Value,
    /// The Presentations row and ServiceItems rows, all columns, keyed by undashed id.
    pub presentation_row: Value,
    pub items: BTreeMap<String, Value>,
    pub source_error: Option<String>,
}

pub fn find_db() -> Result<PathBuf> {
    #[cfg(windows)]
    let root = PathBuf::from(std::env::var("LOCALAPPDATA")?).join("Proclaim/Data");
    #[cfg(not(windows))]
    let root = PathBuf::from(std::env::var("HOME")?).join("Library/Application Support/Proclaim/Data");
    std::fs::read_dir(&root).with_context(|| format!("{}", root.display()))?
        .flatten().map(|d| d.path().join("PresentationManager/PresentationManager.db"))
        .filter_map(|p| Some((p.metadata().ok()?.modified().ok()?, p)))
        .max().map(|(_, p)| p).context("no PresentationManager.db")
}

pub fn open_db(path: &Path) -> Result<Connection> {
    // Read-only, so we can never be the reason Proclaim's database changes.
    let c = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    c.busy_timeout(Duration::from_millis(500))?;
    Ok(c)
}

fn row(conn: &Connection, sql: &str, id: &str) -> Result<Value> {
    let mut stmt = conn.prepare_cached(sql)?;
    let names: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
    let mut rows = stmt.query([id])?;
    let Some(r) = rows.next()? else { return Ok(Value::Null) };
    let mut out = Map::new();
    for (i, name) in names.into_iter().enumerate() {
        out.insert(name, match r.get_ref(i)? {
            ValueRef::Integer(n) => n.into(),
            ValueRef::Real(f) => f.into(),
            ValueRef::Text(t) => String::from_utf8_lossy(t).into(),
            ValueRef::Null | ValueRef::Blob(_) => Value::Null,
        });
    }
    Ok(Value::Object(out))
}

pub fn read_item(conn: &Connection, id: &str) -> Result<Value> {
    row(conn, "SELECT * FROM ServiceItems WHERE ServiceItemId = ?", id)
}

pub struct Client { http: reqwest::Client, base: String }

impl Client {
    pub fn new(base: &str) -> Self {
        Self { http: reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap(), base: base.into() }
    }

    async fn get(&self, path: &str, session: &str) -> Result<Value> {
        let r = self.http.get(format!("{}{path}", self.base)).header("OnAirSessionId", session).send().await?;
        if r.status() == 404 { return Ok(Value::Null); } // off air
        Ok(r.error_for_status()?.json().await?)
    }

    pub async fn snapshot(&self, db: &Path) -> RawSnapshot {
        self.try_snapshot(db).await.unwrap_or_else(|e| RawSnapshot { source_error: Some(format!("{e:#}")), ..Default::default() })
    }

    async fn try_snapshot(&self, db: &Path) -> Result<RawSnapshot> {
        let session = self.http.get(format!("{}/onair/session", self.base)).send().await?.error_for_status()?.text().await?;
        let session = session.trim_start_matches('\u{feff}').trim();
        if session.is_empty() { return Ok(RawSnapshot::default()); }
        let mut snap = RawSnapshot {
            status: self.get("/onair/statusChanged", session).await?,
            presentation: self.get("/presentations/onair", session).await?,
            ..Default::default()
        };
        let conn = open_db(db)?;
        let undash = |v: &Value| v.as_str().unwrap_or_default().replace('-', "");
        snap.presentation_row = row(&conn, "SELECT * FROM Presentations WHERE PresentationId = ?", &undash(&snap.presentation["id"]))?;
        for item in snap.presentation["serviceItems"].as_array().into_iter().flatten() {
            let id = undash(&item["id"]);
            let r = read_item(&conn, &id)?;
            snap.items.insert(id, r);
        }
        // An item added while on air can be showing without being in the on-air order, so never
        // rely on the order to find what is on screen.
        let active = undash(&snap.status["status"]["itemId"]);
        if !active.is_empty() && !snap.items.contains_key(&active) {
            let r = read_item(&conn, &active)?;
            snap.items.insert(active, r);
        }
        Ok(snap)
    }
}

/// How expensive is "re-read every row of the show, every sync"? Uses the biggest real shows.
pub fn bench() -> Result<()> {
    let path = find_db()?;
    let conn = open_db(&path)?;
    let shows: Vec<(String, i64)> = conn.prepare("SELECT PresentationId, sum(length(Content)) FROM ServiceItems GROUP BY 1 ORDER BY 2 DESC LIMIT 5")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
    for (show, bytes) in shows {
        let ids: Vec<String> = conn.prepare("SELECT ServiceItemId FROM ServiceItems WHERE PresentationId = ?")?
            .query_map([&show], |r| r.get(0))?.collect::<Result<_, _>>()?;
        let mut best = Duration::MAX; let mut worst = Duration::ZERO; let mut json = vec![];
        for _ in 0..10 {
            let t = std::time::Instant::now();
            let conn = open_db(&path)?;
            let rows = ids.iter().map(|i| read_item(&conn, i)).collect::<Result<Vec<_>>>()?;
            best = best.min(t.elapsed()); worst = worst.max(t.elapsed());
            json = serde_json::to_vec(&rows)?;
        }
        let mut gz = flate2::write::GzEncoder::new(vec![], flate2::Compression::new(6));
        std::io::Write::write_all(&mut gz, &json)?;
        println!("{} items, {} kB content: read {best:.1?}..{worst:.1?}, {} kB gzipped", ids.len(), bytes / 1000, gz.finish()?.len() / 1000);
    }
    Ok(())
}
