//! The app's saved `localStorage` (docs/design.md §64 「アプリの再起動で前回の状態に戻す」): the
//! check of what the page sends, the reading of what the database holds, and the script that
//! puts it back when a window is created. Pure, so it can be tested without a window.

use std::collections::BTreeMap;

/// The longest JSON text (in bytes) that is kept.
pub const MAX_JSON_LEN: usize = 1024 * 1024;

/// Only keys with this prefix are kept (and restored).
pub const KEY_PREFIX: &str = "serpiff-";

/// Checks the JSON the page sends: an object whose keys all start with [`KEY_PREFIX`] and whose
/// values are all strings, at most [`MAX_JSON_LEN`] bytes long. The text itself is what gets
/// stored, so a value that passes is saved as it came.
pub fn validate(json: &str) -> Result<(), String> {
    if json.len() > MAX_JSON_LEN {
        return Err(format!(
            "the local storage is {} bytes, over the {MAX_JSON_LEN} limit",
            json.len()
        ));
    }
    parse_entries(json).map(|_| ())
}

fn parse_entries(json: &str) -> Result<BTreeMap<String, String>, String> {
    let value: serde_json::Value =
        serde_json::from_str(json).map_err(|e| format!("not valid JSON: {e}"))?;
    let serde_json::Value::Object(map) = value else {
        return Err("not a JSON object".to_string());
    };
    let mut entries = BTreeMap::new();
    for (key, value) in map {
        if !key.starts_with(KEY_PREFIX) {
            return Err(format!(
                "the key {key:?} does not start with {KEY_PREFIX:?}"
            ));
        }
        let serde_json::Value::String(text) = value else {
            return Err(format!("the value of {key:?} is not a string"));
        };
        entries.insert(key, text);
    }
    Ok(entries)
}

/// The entries to put back, from the saved text: `None` when there is no row, or the text is
/// broken or over the limit (a warning is logged for those two; it is not an error). An empty
/// object is `Some` (the page had no `serpiff-` keys, and that is restored too).
pub fn restorable(saved: Option<&str>) -> Option<BTreeMap<String, String>> {
    let saved = saved?;
    if saved.len() > MAX_JSON_LEN {
        tracing::warn!("the saved local storage is over the limit; not restoring it");
        return None;
    }
    match parse_entries(saved) {
        Ok(entries) => Some(entries),
        Err(e) => {
            tracing::warn!(error = %e, "the saved local storage is broken; not restoring it");
            None
        }
    }
}

/// `json` as a JS expression that cannot end a `<script>` or a line: `<`, `>`, `&`, U+2028 and
/// U+2029 become `\uXXXX` (JSON allows that inside strings, and JS reads it the same way).
pub(crate) fn embed(value: &serde_json::Value) -> String {
    let json = serde_json::to_string(value).expect("a JSON value serializes");
    let mut out = String::with_capacity(json.len());
    for c in json.chars() {
        match c {
            '<' | '>' | '&' | '\u{2028}' | '\u{2029}' => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out
}

/// The name of the `sessionStorage` mark that says this window has been restored already. It
/// survives a reload (⌘R) and is empty in a new window, which is how the two are told apart.
pub const RESTORED_MARK: &str = "serpiff-restored";

/// The initialization script that restores `entries` into `localStorage`, or `None` when there
/// is no usable saved value. It does nothing unless this origin is `origin`
/// (`http://127.0.0.1:<port>`) and `sessionStorage` has no [`RESTORED_MARK`] (a reload must not
/// overwrite newer values with the ones from when the window was created). Otherwise it sets the
/// mark, removes every [`KEY_PREFIX`] key (an earlier launch that had the same port may have
/// left old ones in WebKit) and writes the saved ones. Everything is inside try/catch, so an
/// unusable storage leaves the page as it is.
pub fn restore_script(origin: &str, saved: Option<&str>) -> Option<String> {
    let entries = restorable(saved)?;
    let entries = serde_json::to_value(entries).expect("a map of strings serializes");
    let q = |s: &str| embed(&serde_json::Value::String(s.to_string()));
    Some(format!(
        "(function(){{try{{\
if(location.origin!=={origin})return;\
var m=window.sessionStorage;\
if(m.getItem({mark})!==null)return;\
m.setItem({mark},\"1\");\
var s=window.localStorage;\
var d=[];\
for(var i=s.length;i--;){{var n=s.key(i);if(n!==null)if(n.indexOf({prefix})===0)d.push(n);}}\
for(var j=0;j!==d.length;j++)s.removeItem(d[j]);\
var e={entries};\
for(var k in e){{if(Object.prototype.hasOwnProperty.call(e,k))s.setItem(k,e[k]);}}\
}}catch(_){{}}}})();",
        origin = q(origin),
        mark = q(RESTORED_MARK),
        prefix = q(KEY_PREFIX),
        entries = embed(&entries),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pad(len: usize) -> String {
        // `{"serpiff-a":"xxx"}` of exactly `len` bytes.
        let overhead = r#"{"serpiff-a":""}"#.len();
        format!(r#"{{"serpiff-a":"{}"}}"#, "x".repeat(len - overhead))
    }

    #[test]
    fn validate_accepts_serpiff_string_objects_and_the_limit() {
        assert!(validate("{}").is_ok());
        assert!(validate(r#"{"serpiff-a":"1","serpiff-b":"{\"x\":2}"}"#).is_ok());
        assert!(validate(&pad(MAX_JSON_LEN)).is_ok());
        assert!(validate(&pad(MAX_JSON_LEN + 1)).is_err());
    }

    #[test]
    fn validate_rejects_other_shapes() {
        assert!(validate(r#"{"serpiff-a":1}"#).is_err());
        assert!(validate(r#"{"serpiff-a":null}"#).is_err());
        assert!(validate(r#"{"serpiff-a":{"b":"c"}}"#).is_err());
        assert!(validate(r#"{"other":"x"}"#).is_err());
        assert!(validate(r#"{"serpiff-a":"x","other":"y"}"#).is_err());
        assert!(validate(r#"["serpiff-a"]"#).is_err());
        assert!(validate(r#""serpiff-a""#).is_err());
        assert!(validate("null").is_err());
        assert!(validate("not json").is_err());
        assert!(validate("").is_err());
    }

    #[test]
    fn no_usable_saved_value_gives_no_script() {
        let origin = "http://127.0.0.1:1";
        assert!(restore_script(origin, None).is_none());
        assert!(restore_script(origin, Some("{}")).is_some());
        assert!(restore_script(origin, Some("broken")).is_none());
        assert!(restore_script(origin, Some(r#"{"serpiff-a":1}"#)).is_none());
        assert!(restore_script(origin, Some(r#"{"other":"x"}"#)).is_none());
        assert!(restore_script(origin, Some(&pad(MAX_JSON_LEN + 1))).is_none());
    }

    #[test]
    fn script_has_no_raw_html_or_line_separators_and_round_trips() {
        let value = "a</script><!--&\u{2028}\u{2029}\"\\\n日本語";
        let saved = serde_json::json!({ "serpiff-a": value, "serpiff-b": "{\"x\":1}" }).to_string();
        let script = restore_script("http://127.0.0.1:1", Some(&saved)).unwrap();
        for bad in ["</script>", "<", ">", "&", "\u{2028}", "\u{2029}"] {
            assert!(!script.contains(bad), "script contains {bad:?}");
        }
        // The embedded object, read back as JSON, is the original.
        let start = script.find("var e=").unwrap() + "var e=".len();
        let end = script.find(";for(var k in e)").unwrap();
        let back: BTreeMap<String, String> = serde_json::from_str(&script[start..end]).unwrap();
        assert_eq!(back["serpiff-a"], value);
        assert_eq!(back["serpiff-b"], "{\"x\":1}");
    }

    /// Runs the script in node against stand-ins for `localStorage` and `sessionStorage`
    /// (`None` without `node`) and returns both afterwards as JSON.
    fn run_in_node(
        script: &str,
        origin: &str,
        local: &[(&str, &str)],
        session: &[(&str, &str)],
    ) -> Option<(BTreeMap<String, String>, BTreeMap<String, String>)> {
        let local: BTreeMap<_, _> = local.iter().copied().collect();
        let session: BTreeMap<_, _> = session.iter().copied().collect();
        let harness = format!(
            "const mk=o=>{{const d=new Map(Object.entries(o));return {{d,\
get length(){{return d.size}},key:i=>[...d.keys()][i]??null,\
getItem:k=>d.has(k)?d.get(k):null,setItem:(k,v)=>d.set(String(k),String(v)),\
removeItem:k=>d.delete(k)}}}};\
const L=mk({local}),S=mk({session});\
globalThis.window={{localStorage:L,sessionStorage:S}};\
globalThis.location={{origin:{origin}}};\
{script}\n\
console.log(JSON.stringify([Object.fromEntries(L.d),Object.fromEntries(S.d)]));",
            local = serde_json::to_string(&local).unwrap(),
            session = serde_json::to_string(&session).unwrap(),
            origin = serde_json::to_string(origin).unwrap(),
        );
        let out = std::process::Command::new("node")
            .args(["-e", &harness])
            .output()
            .ok()?;
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).ok()
    }

    fn map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn script_in_node_restores_once_per_window_and_replaces_old_serpiff_keys() {
        let origin = "http://127.0.0.1:4000";
        let tricky = "a</script>&b\\c\nd\u{2028}e\u{2029}f\"g'h日本語";
        let saved = serde_json::json!({ "serpiff-a": "1", "serpiff-b": tricky }).to_string();
        let script = restore_script(origin, Some(&saved)).unwrap();
        let mark = [(RESTORED_MARK, "1")];
        let Some((local, session)) = run_in_node(&script, origin, &[], &[]) else {
            eprintln!("node is not available; skipping");
            return;
        };
        // No mark: written, with the awkward value back as it was, and the mark is set.
        assert_eq!(local, map(&[("serpiff-a", "1"), ("serpiff-b", tricky)]));
        assert_eq!(session, map(&mark));

        // No mark: old `serpiff-` keys (a reused port) are removed, other keys stay.
        let (local, _) = run_in_node(
            &script,
            origin,
            &[("serpiff-old", "x"), ("serpiff-a", "stale"), ("theme", "t")],
            &[("serpiff-token", "tok")],
        )
        .unwrap();
        assert_eq!(
            local,
            map(&[("serpiff-a", "1"), ("serpiff-b", tricky), ("theme", "t")])
        );

        // The mark is there (a reload): nothing changes.
        let (local, session) = run_in_node(&script, origin, &[("serpiff-z", "9")], &mark).unwrap();
        assert_eq!(local, map(&[("serpiff-z", "9")]));
        assert_eq!(session, map(&mark));

        // Another origin: nothing changes, no mark.
        let (local, session) =
            run_in_node(&script, "http://127.0.0.1:4001", &[("serpiff-z", "9")], &[]).unwrap();
        assert_eq!(local, map(&[("serpiff-z", "9")]));
        assert!(session.is_empty());

        // An empty saved object clears the `serpiff-` keys.
        let empty = restore_script(origin, Some("{}")).unwrap();
        let (local, session) =
            run_in_node(&empty, origin, &[("serpiff-z", "9"), ("theme", "t")], &[]).unwrap();
        assert_eq!(local, map(&[("theme", "t")]));
        assert_eq!(session, map(&mark));
    }
}
