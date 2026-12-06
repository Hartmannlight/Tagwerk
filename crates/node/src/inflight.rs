//! Inflight markers `<data_dir>/inflight/<attemptId>.json` (spec 7.5): written (fsync) before the first byte,
//! updated on progress (max. 1×/s), kept until the hub acknowledged the terminal result.
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use std::collections::HashMap;
use std::sync::Mutex;
use tagwerk_protocol::{InflightReport, InflightState};

pub struct InflightStore {
    dir: PathBuf,
    last_write: Mutex<HashMap<String, Instant>>,
}

impl InflightStore {
    pub fn open(data_dir: &Path) -> std::io::Result<InflightStore> {
        let dir = data_dir.join("inflight");
        std::fs::create_dir_all(&dir)?;
        Ok(InflightStore { dir, last_write: Mutex::new(HashMap::new()) })
    }

    fn path(&self, attempt_id: &str) -> PathBuf {
        // attempt ids come from the hub; keep only safe characters for the file name
        let safe: String = attempt_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
        self.dir.join(format!("{safe}.json"))
    }

    /// Durable write (tmp + fsync + rename).
    pub fn write(&self, r: &InflightReport) -> std::io::Result<()> {
        let p = self.path(&r.attempt_id);
        let tmp = p.with_extension("json.tmp");
        {
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(&serde_json::to_vec(r).expect("json"))?;
            f.sync_all()?;
        }
        std::fs::rename(&tmp, &p)?;
        self.last_write.lock().unwrap().insert(r.attempt_id.clone(), Instant::now());
        Ok(())
    }

    /// Progress update, throttled to 1 write per second.
    pub fn write_throttled(&self, r: &InflightReport) -> std::io::Result<()> {
        let due = self.last_write.lock().unwrap().get(&r.attempt_id).is_none_or(|t| t.elapsed() >= Duration::from_secs(1));
        if due {
            self.write(r)
        } else {
            Ok(())
        }
    }

    pub fn remove(&self, attempt_id: &str) {
        let _ = std::fs::remove_file(self.path(attempt_id));
        self.last_write.lock().unwrap().remove(attempt_id);
    }

    pub fn all(&self) -> Vec<InflightReport> {
        let mut out = vec![];
        if let Ok(rd) = std::fs::read_dir(&self.dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.extension().is_some_and(|x| x == "json") {
                    if let Ok(r) = std::fs::read(&p).map_err(|_| ()).and_then(|b| serde_json::from_slice::<InflightReport>(&b).map_err(|_| ())) {
                        out.push(r);
                    }
                }
            }
        }
        out.sort_by(|a, b| a.attempt_id.cmp(&b.attempt_id));
        out
    }

    /// Node start: a marker still in `started` means the process died mid-print → `unknown` (spec 7.5).
    pub fn recover_after_start(&self) -> usize {
        let mut n = 0;
        for mut r in self.all() {
            if r.state == InflightState::Started {
                r.state = InflightState::Unknown;
                r.code = Some("node_restart".into());
                r.message = Some("Node wurde während des Drucks neu gestartet".into());
                let _ = self.write(&r);
                n += 1;
            }
        }
        n
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rep(id: &str, state: InflightState) -> InflightReport {
        InflightReport { job_id: "j".into(), attempt_id: id.into(), printer_id: "p".into(), state, labels_done: 2, bytes_sent: 10, safe: None, confirmation: None, code: None, message: None }
    }

    #[test]
    fn started_markers_become_unknown_on_restart() {
        let d = tempfile::tempdir().unwrap();
        let s = InflightStore::open(d.path()).unwrap();
        s.write(&rep("att_1", InflightState::Started)).unwrap();
        s.write(&rep("att_2", InflightState::Completed)).unwrap();
        assert_eq!(s.recover_after_start(), 1);
        let all = s.all();
        assert_eq!(all[0].state, InflightState::Unknown);
        assert_eq!(all[0].labels_done, 2);
        assert_eq!(all[1].state, InflightState::Completed);
        s.remove("att_1");
        assert_eq!(s.all().len(), 1);
    }

    #[test]
    fn hostile_ids_stay_inside_the_directory() {
        let d = tempfile::tempdir().unwrap();
        let s = InflightStore::open(d.path()).unwrap();
        s.write(&rep("../../etc/x", InflightState::Started)).unwrap();
        assert!(d.path().join("inflight").join("etcx.json").exists());
    }
}
