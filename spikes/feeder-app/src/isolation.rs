//! Each feed is this same binary re-run as a child: `--feed slides`, `--feed audio`. A segfault
//! in libwebrtc, which no Rust panic handler can catch, then costs one feed a restart.
use std::{process::Stdio, time::{Duration, Instant}};

use anyhow::Result;
use tokio::{io::{AsyncBufReadExt, BufReader}, process::Command, sync::watch, time::sleep};

pub const FEEDS: [&str; 2] = ["slides", "audio"];

#[derive(Clone, Debug, Default)]
pub struct FeedStatus { pub pid: Option<u32>, pub line: String, pub starts: u32, pub last: Option<Instant> }

/// Keep one feed running forever; its stdout lines are its status.
pub async fn supervise(feed: &'static str, tx: watch::Sender<FeedStatus>) {
    loop {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        // The child holds our end of stdin: when we die, however we die, it reads EOF and exits.
        cmd.args(["--feed", feed]).stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashing over the slides
        match cmd.spawn() {
            Ok(mut child) => {
                let pid = child.id();
                tx.send_modify(|s| { s.pid = pid; s.starts += 1; });
                let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    tx.send_modify(|s| { s.line = line; s.last = Some(Instant::now()); });
                }
                let status = child.wait().await;
                tx.send_modify(|s| { s.pid = None; s.line = format!("restarting ({status:?})"); });
            }
            Err(e) => tx.send_modify(|s| s.line = format!("could not start: {e}")),
        }
        sleep(Duration::from_secs(1)).await;
    }
}

/// The child side. The feeds here only tick: the real ones are exercised elsewhere.
pub async fn child(feed: &str) -> Result<()> {
    std::thread::spawn(|| {
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        std::process::exit(0);
    });
    let proclaim = crate::proclaim::Client::new("http://127.0.0.1:52195");
    let db = crate::proclaim::find_db().unwrap_or_default();
    for n in 0.. {
        match feed {
            "slides" => {
                let s = proclaim.snapshot(&db).await;
                let state = if s.source_error.is_some() { "Proclaim not reachable" } else if s.status.is_null() { "off air" } else { "on air" };
                println!("{state} (poll {n})");
            }
            _ => println!("{} input device(s) (poll {n})", cpal::traits::HostTrait::input_devices(&cpal::default_host()).map(|d| d.count()).unwrap_or(0)),
        }
        sleep(Duration::from_millis(500)).await;
    }
    Ok(())
}

/// Crash the audio child the way native code would, and watch what slides does.
#[cfg(unix)]
pub async fn test() -> Result<()> {
    let (stx, srx) = watch::channel(FeedStatus::default());
    let (atx, arx) = watch::channel(FeedStatus::default());
    tokio::spawn(supervise("slides", stx));
    tokio::spawn(supervise("audio", atx));
    sleep(Duration::from_secs(3)).await;
    println!("supervisor {} slides {:?} audio {:?}", std::process::id(), srx.borrow().pid, arx.borrow().pid);
    let pid = arx.borrow().pid.unwrap();
    // ABRT, not SEGV: Rust's stack-overflow handler swallows the first SEGV sent from outside.
    Command::new("kill").args(["-ABRT", &pid.to_string()]).status().await?;
    let (t, mut worst) = (Instant::now(), Duration::ZERO);
    while t.elapsed() < Duration::from_secs(5) {
        worst = worst.max(srx.borrow().last.unwrap().elapsed());
        sleep(Duration::from_millis(20)).await;
    }
    anyhow::ensure!(arx.borrow().starts == 2, "audio never crashed, so this proved nothing");
    println!("after audio aborted: slides starts={} longest gap {worst:.1?}; audio starts={} line {:?}",
        srx.borrow().starts, arx.borrow().starts, arx.borrow().line);
    println!("children {:?} {:?}; now SIGKILL me and check they exit", srx.borrow().pid.unwrap(), arx.borrow().pid.unwrap());
    sleep(Duration::from_secs(3600)).await;
    Ok(())
}
#[cfg(not(unix))]
pub async fn test() -> Result<()> { anyhow::bail!("unix only") }
