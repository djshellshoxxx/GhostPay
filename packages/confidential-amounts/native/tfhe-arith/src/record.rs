//! Minimal JSON writer, JSONL checkpoint recorder and latency statistics (no serde_json dependency).
//! Only this program writes and re-reads these files; resume parsing relies on that fixed format.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;

pub enum Json {
    Null,
    Bool(bool),
    /// Unsigned integers are written as decimal strings when above 2^53 so JavaScript readers never lose precision.
    UInt(u128),
    Float(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    pub fn u(v: u128) -> Json {
        Json::UInt(v)
    }
    pub fn f(v: f64) -> Json {
        Json::Float(v)
    }
    pub fn b(v: bool) -> Json {
        Json::Bool(v)
    }
    pub fn s(v: &str) -> Json {
        Json::Str(v.to_string())
    }
    pub fn arr(v: Vec<Json>) -> Json {
        Json::Arr(v)
    }
    pub fn obj(v: Vec<(&str, Json)>) -> Json {
        Json::Obj(v.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
    }

    pub fn write(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::UInt(v) => {
                if *v <= (1u128 << 53) {
                    out.push_str(&v.to_string())
                } else {
                    out.push('"');
                    out.push_str(&v.to_string());
                    out.push('"');
                }
            }
            Json::Float(v) => {
                if v.is_finite() {
                    out.push_str(&format!("{v}"))
                } else {
                    out.push_str("null")
                }
            }
            Json::Str(s) => {
                out.push('"');
                for ch in s.chars() {
                    match ch {
                        '"' => out.push_str("\\\""),
                        '\\' => out.push_str("\\\\"),
                        '\n' => out.push_str("\\n"),
                        c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                        c => out.push(c),
                    }
                }
                out.push('"');
            }
            Json::Arr(items) => {
                out.push('[');
                for (i, it) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    it.write(out);
                }
                out.push(']');
            }
            Json::Obj(fields) => {
                out.push('{');
                for (i, (k, v)) in fields.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    Json::Str(k.clone()).write(out);
                    out.push(':');
                    v.write(out);
                }
                out.push('}');
            }
        }
    }

    pub fn to_line(&self) -> String {
        let mut s = String::new();
        self.write(&mut s);
        s
    }
}

pub struct Done {
    pub pass: bool,
    pub raw: String,
}

/// Appends one JSON object per line to `<dir>/<name>.jsonl`, flushing and syncing after every line so an interrupted
/// run loses at most the case in progress. With `resume`, previously recorded case ids are loaded and skipped.
pub struct Recorder {
    file: File,
    pub done: BTreeMap<String, Done>,
    run_key: String,
}

pub fn field_str<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let pat = format!("\"{key}\":\"");
    let start = line.find(&pat)? + pat.len();
    let end = line[start..].find('"')? + start;
    Some(&line[start..end])
}

impl Recorder {
    /// `run_key` binds every line to the source hash and campaign inputs. On resume, a recorded line with a different
    /// key aborts the run instead of being counted (records from another binary or other inputs are never mixed in).
    pub fn open(dir: &str, name: &str, resume: bool, run_key: &str) -> Recorder {
        fs::create_dir_all(dir).expect("create out dir");
        let path: PathBuf = [dir, &format!("{name}.jsonl")].iter().collect();
        let mut done = BTreeMap::new();
        if resume && path.exists() {
            let f = File::open(&path).expect("open checkpoint");
            for line in BufReader::new(f).lines() {
                let line = line.expect("read checkpoint");
                // A torn final line (crash mid-write) has no closing brace and is ignored; the case reruns.
                if !line.ends_with('}') {
                    continue;
                }
                if let Some(id) = field_str(&line, "id") {
                    let key = field_str(&line, "run_key").unwrap_or("");
                    if key != run_key {
                        panic!("resume refused: {name} record {id} has run_key {key:?}, this run is {run_key:?}");
                    }
                    done.insert(id.to_string(), Done { pass: line.contains("\"pass\":true"), raw: line.clone() });
                }
            }
        }
        let file = if resume {
            let ends_clean = fs::read(&path).map(|b| b.is_empty() || b.ends_with(b"\n")).unwrap_or(true);
            let mut f = OpenOptions::new().create(true).append(true).open(&path).expect("open append");
            if !ends_clean {
                // Terminate the torn line so the next record starts on its own line.
                f.write_all(b"\n").expect("terminate torn line");
            }
            f
        } else {
            File::create(&path).expect("create")
        };
        Recorder { file, done, run_key: run_key.to_string() }
    }

    /// Writes a case record, adding the run key.
    pub fn case(&mut self, j: Json) {
        let j = match j {
            Json::Obj(mut fields) => {
                fields.push(("run_key".to_string(), Json::Str(self.run_key.clone())));
                Json::Obj(fields)
            }
            other => other,
        };
        self.line(j);
    }

    pub fn line(&mut self, j: Json) {
        let mut s = j.to_line();
        s.push('\n');
        self.file.write_all(s.as_bytes()).expect("write checkpoint");
        self.file.sync_data().expect("sync checkpoint");
    }
}

#[derive(Default)]
pub struct Stats {
    v: Vec<f64>,
}

impl Stats {
    pub fn push(&mut self, x: f64) {
        self.v.push(x);
    }
    pub fn json(&self) -> Json {
        if self.v.is_empty() {
            return Json::obj(vec![("n", Json::u(0))]);
        }
        let mut s = self.v.clone();
        s.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let q = |p: f64| s[((s.len() - 1) as f64 * p).round() as usize];
        let mean = s.iter().sum::<f64>() / s.len() as f64;
        Json::obj(vec![
            ("n", Json::u(s.len() as u128)),
            ("min", Json::f(s[0])),
            ("p50", Json::f(q(0.5))),
            ("p95", Json::f(q(0.95))),
            ("max", Json::f(s[s.len() - 1])),
            ("mean", Json::f((mean * 10.0).round() / 10.0)),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_escapes_and_big_ints_as_strings() {
        let j = Json::obj(vec![
            ("a", Json::u(5)),
            ("b", Json::u(u64::MAX as u128)),
            ("s", Json::s("q\"\\\n")),
            ("n", Json::Null),
        ]);
        assert_eq!(j.to_line(), r#"{"a":5,"b":"18446744073709551615","s":"q\"\\\n","n":null}"#);
    }

    #[test]
    fn resume_skips_recorded_ids_and_ignores_torn_line() {
        let dir = std::env::temp_dir().join(format!("tfhe-arith-rec-{}", std::process::id()));
        let d = dir.to_str().unwrap();
        {
            let mut r = Recorder::open(d, "t", false, "k1");
            r.case(Json::obj(vec![("id", Json::s("x1")), ("pass", Json::b(true))]));
            r.case(Json::obj(vec![("id", Json::s("x2")), ("pass", Json::b(false))]));
        }
        let mut f = OpenOptions::new().append(true).open(dir.join("t.jsonl")).unwrap();
        f.write_all(b"{\"id\":\"x3\",\"pa").unwrap();
        drop(f);
        {
            let mut r = Recorder::open(d, "t", true, "k1");
            assert!(r.done["x1"].pass);
            assert!(!r.done["x2"].pass);
            assert!(!r.done.contains_key("x3"));
            r.case(Json::obj(vec![("id", Json::s("x4")), ("pass", Json::b(true))]));
        }
        // The torn line was terminated, so x4 is readable on its own line.
        let r = Recorder::open(d, "t", true, "k1");
        assert!(r.done["x4"].pass);
        // A different run key is refused.
        let refused = std::panic::catch_unwind(|| Recorder::open(d, "t", true, "k2"));
        assert!(refused.is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
