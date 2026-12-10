//! Two files, because they have different owners and different secrecy:
//! - `pairing.json`: written by pairing, holds the key. Owner-only.
//! - `settings.json`: what an operator picks on this machine. Safe to paste into a bug report.
//!
//! The schedule is deliberately in neither: the server should own it (#209 comment).
use std::{fs, io::Write, path::Path};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

#[derive(Serialize, Deserialize, PartialEq, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Pairing { pub server_url: String, pub write_key: String }

#[derive(Serialize, Deserialize, PartialEq, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings { pub slides: bool, pub audio: Option<AudioSettings> }

#[derive(Serialize, Deserialize, PartialEq, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AudioSettings { pub device_id: String, pub device_name: String, pub channel: usize }

/// None only when the file isn't there. A file we can't read is an error, never "use defaults":
/// silently forgetting the sound board is how an unattended machine goes quiet.
pub fn load<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match fs::read(path) {
        Ok(b) => Ok(Some(serde_json::from_slice(&b).with_context(|| format!("{} is damaged", path.display()))?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("{}", path.display())),
    }
}

/// Write-then-rename, so a power cut leaves the old file or the new one.
pub fn save<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    fs::create_dir_all(path.parent().context("no parent")?)?;
    let tmp = path.with_extension("tmp");
    let _ = fs::remove_file(&tmp);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut f = options.open(&tmp)?;
    f.write_all(&serde_json::to_vec_pretty(value)?)?;
    f.sync_all()?;
    drop(f); // Windows won't rename an open file
    Ok(fs::rename(&tmp, path)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn survives_overwrite_and_refuses_damage() {
        let dir = std::env::temp_dir().join(format!("feeder-spike-{}", std::process::id()));
        let path = dir.join("pairing.json");
        assert_eq!(load::<Pairing>(&path).unwrap(), None);
        for key in ["one", "two"] {
            let p = Pairing { server_url: "https://example.org".into(), write_key: key.into() };
            save(&path, &p).unwrap();
            assert_eq!(load(&path).unwrap(), Some(p));
        }
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(&path).unwrap().permissions()) & 0o777, 0o600);
        fs::write(&path, "{\"serverUrl\":").unwrap();
        assert!(load::<Pairing>(&path).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
