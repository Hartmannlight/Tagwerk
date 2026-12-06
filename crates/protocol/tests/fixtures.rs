//! Shared fixtures (packages/protocol/fixtures) must deserialize and re-serialize losslessly (spec 7.4).
use serde_json::Value;
use std::path::PathBuf;
use tagwerk_protocol::*;

fn normalize(v: &Value) -> Value {
    match v {
        Value::Number(n) => serde_json::json!(n.as_f64().unwrap()),
        Value::Array(a) => Value::Array(a.iter().map(normalize).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), normalize(v))).collect()),
        x => x.clone(),
    }
}

fn fixtures() -> Vec<(String, String)> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/protocol/fixtures");
    let mut out = vec![];
    for e in std::fs::read_dir(&dir).expect("fixtures dir") {
        let p = e.unwrap().path();
        if p.extension().and_then(|s| s.to_str()) == Some("json") {
            out.push((p.file_name().unwrap().to_string_lossy().to_string(), std::fs::read_to_string(&p).unwrap()));
        }
    }
    out.sort();
    out
}

#[test]
fn all_fixtures_round_trip() {
    let fx = fixtures();
    assert!(fx.len() >= 27, "expected all message fixtures, got {}", fx.len());
    for (name, text) in fx {
        let env = parse(&text).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(format!("{}.json", env.msg.type_name()), name);
        let again = encode(&env.id, env.re.as_deref(), &env.msg);
        let a = normalize(&serde_json::from_str::<Value>(&text).unwrap());
        let b = normalize(&serde_json::from_str::<Value>(&again).unwrap());
        assert_eq!(a, b, "{name} did not round-trip");
    }
}

#[test]
fn unknown_type_and_fields() {
    let e = parse(r#"{"t":"future.thing","id":"x1","p":{}}"#).unwrap_err();
    assert_eq!(e.code(), "unknown_type");
    assert_eq!(e.id(), Some("x1"));
    // unknown fields are ignored
    let env = parse(r#"{"t":"job.started","id":"x2","p":{"jobId":"j","attemptId":"a","newField":1}}"#).unwrap();
    assert_eq!(env.msg, Message::JobStarted(JobRef { job_id: "j".into(), attempt_id: "a".into() }));
    let bad = parse(r#"{"t":"job.started","id":"x3","p":{"jobId":"j"}}"#).unwrap_err();
    assert_eq!(bad.code(), "invalid_payload");
}

#[test]
fn binary_frame_round_trip() {
    let h = BinaryHeader { t: "job.page".into(), job_id: "j".into(), attempt_id: "a".into(), hash: Some("sha256:00".into()), encoding: "deflate-raw".into() };
    let f = encode_binary(&h, &[1, 2, 3]);
    let (h2, p) = decode_binary(&f).unwrap();
    assert_eq!(h, h2);
    assert_eq!(p, &[1, 2, 3]);
    assert!(decode_binary(&[0, 0, 0, 9, 1]).is_err());
}
