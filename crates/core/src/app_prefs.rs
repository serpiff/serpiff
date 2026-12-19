//! The app's display preferences (docs/design.md §102): the check and merge of what the page
//! sends, and the script that hands the saved value to a window when it is created. Pure, so it
//! can be tested without a window. The keys inside are the web's business; nothing here knows them.

use serde_json::{Map, Value};

use crate::app_local_storage::embed;

/// The longest JSON text (in bytes) that is kept.
pub const MAX_JSON_LEN: usize = 16 * 1024;

/// The global the initialization script sets: the saved object, or `null` when there is no row.
pub const GLOBAL_NAME: &str = "__SERPIFF_APP_PREFS__";

/// Lays `patch` (a JSON object of strings, booleans, numbers and nulls) over `saved` (the stored
/// text, `None` when there is no row) and returns the whole as JSON text, at most
/// [`MAX_JSON_LEN`] bytes. A saved text that is broken or not an object is started over from
/// an empty object (the next save repairs it) with a warning. Keys come out sorted.
pub fn merge_patch(saved: Option<&str>, patch: &str) -> Result<String, String> {
    let patch = parse_patch(patch)?;
    let mut merged = match saved.map(serde_json::from_str::<Value>) {
        None => Map::new(),
        Some(Ok(Value::Object(map))) => map,
        Some(_) => {
            tracing::warn!("the saved app prefs are broken; starting over from an empty object");
            Map::new()
        }
    };
    for (key, value) in patch {
        merged.insert(key, value);
    }
    let text = serde_json::to_string(&Value::Object(merged)).expect("a JSON value serializes");
    if text.len() > MAX_JSON_LEN {
        return Err(format!(
            "the app prefs would be {} bytes, over the {MAX_JSON_LEN} limit",
            text.len()
        ));
    }
    Ok(text)
}

fn parse_patch(patch: &str) -> Result<Map<String, Value>, String> {
    if patch.len() > MAX_JSON_LEN {
        return Err(format!(
            "the patch is {} bytes, over the {MAX_JSON_LEN} limit",
            patch.len()
        ));
    }
    let value: Value = serde_json::from_str(patch).map_err(|e| format!("not valid JSON: {e}"))?;
    let Value::Object(map) = value else {
        return Err("not a JSON object".to_string());
    };
    for (key, value) in &map {
        if matches!(value, Value::Array(_) | Value::Object(_)) {
            return Err(format!(
                "the value of {key:?} is not a string, boolean, number or null"
            ));
        }
    }
    Ok(map)
}

/// The initialization script that sets `window.__SERPIFF_APP_PREFS__`, or `None` when the read
/// failed (`Err`; the page then has no embedded value). `Ok(Some(json))` embeds the saved object;
/// `Ok(None)` (no row) and a saved text that is broken or not an object (warned) embed `null`.
/// The object is embedded as `JSON.parse("<escaped JSON text>")`, not as an object literal (a
/// literal `__proto__` key would set the prototype). The string literal is escaped like the
/// localStorage restore (`<`, `>`, `&`, U+2028, U+2029 as `\uXXXX`, plus JSON's own escapes).
pub fn prefs_script(saved: Result<Option<&str>, ()>) -> Option<String> {
    let saved = saved.ok()?;
    let value = match saved.map(serde_json::from_str::<Value>) {
        None => Value::Null,
        Some(Ok(value @ Value::Object(_))) => value,
        Some(_) => {
            tracing::warn!("the saved app prefs are broken; embedding null");
            Value::Null
        }
    };
    let expr = match value {
        Value::Null => "null".to_string(),
        value => {
            let text = serde_json::to_string(&value).expect("a JSON value serializes");
            format!("JSON.parse({})", embed(&Value::String(text)))
        }
    };
    Some(format!("window.{GLOBAL_NAME} = {expr};"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    #[test]
    fn merge_lays_the_patch_over_the_saved_value() {
        let out = merge_patch(None, r#"{"b":true,"a":"x"}"#).unwrap();
        assert_eq!(out, r#"{"a":"x","b":true}"#); // sorted
        let out = merge_patch(Some(&out), r#"{"b":false,"c":3,"d":null}"#).unwrap();
        assert_eq!(value(&out), value(r#"{"a":"x","b":false,"c":3,"d":null}"#));
        assert_eq!(merge_patch(Some("{}"), "{}").unwrap(), "{}");
    }

    #[test]
    fn merge_starts_over_from_a_broken_saved_value() {
        for saved in ["broken", "[1]", "null", ""] {
            assert_eq!(
                merge_patch(Some(saved), r#"{"a":1}"#).unwrap(),
                r#"{"a":1}"#
            );
        }
    }

    #[test]
    fn merge_rejects_bad_patches() {
        for patch in [
            r#"{"a":[1]}"#,
            r#"{"a":{"b":1}}"#,
            "[]",
            "null",
            r#""x""#,
            "1",
            "not json",
            "",
        ] {
            assert!(merge_patch(None, patch).is_err(), "{patch:?}");
        }
    }

    #[test]
    fn merge_limits_the_result_to_16_kib() {
        // `{"k":"xxx"}` of exactly the limit.
        let fill = |len: usize| {
            let overhead = r#"{"k":""}"#.len();
            format!(r#"{{"k":"{}"}}"#, "x".repeat(len - overhead))
        };
        assert_eq!(
            merge_patch(None, &fill(MAX_JSON_LEN)).unwrap().len(),
            MAX_JSON_LEN
        );
        assert!(merge_patch(None, &fill(MAX_JSON_LEN + 1)).is_err());
        // The patch is small but the result is over.
        let saved = fill(MAX_JSON_LEN);
        assert!(merge_patch(Some(&saved), r#"{"j":1}"#).is_err());
        // Replacing the big value keeps it under.
        assert!(merge_patch(Some(&saved), r#"{"k":"y"}"#).is_ok());
    }

    #[test]
    fn script_cases() {
        assert_eq!(prefs_script(Err(())), None);
        assert_eq!(
            prefs_script(Ok(None)).as_deref(),
            Some("window.__SERPIFF_APP_PREFS__ = null;")
        );
        assert_eq!(
            prefs_script(Ok(Some(r#"{"a":1}"#))).as_deref(),
            Some(r#"window.__SERPIFF_APP_PREFS__ = JSON.parse("{\"a\":1}");"#)
        );
        for broken in ["broken", "[1]", "3"] {
            assert_eq!(
                prefs_script(Ok(Some(broken))).as_deref(),
                Some("window.__SERPIFF_APP_PREFS__ = null;")
            );
        }
    }

    #[test]
    fn script_escapes_and_round_trips_in_node() {
        let tricky = "a</script><!--&\u{2028}\u{2029}\"\\\n日本語";
        let mut object = Map::new();
        object.insert("__proto__".to_string(), Value::String("p".to_string()));
        object.insert("a".to_string(), Value::String(tricky.to_string()));
        object.insert("b".to_string(), Value::Bool(true));
        let saved = Value::Object(object).to_string();
        let script = prefs_script(Ok(Some(&saved))).unwrap();
        for bad in ["</script>", "<", ">", "&", "\u{2028}", "\u{2029}"] {
            assert!(!script.contains(bad), "script contains {bad:?}");
        }
        // `__proto__` must stay an own key: report the keys, and the values through JSON.
        let harness = format!(
            "globalThis.window={{}};{script}\nconst o=window.{GLOBAL_NAME};\
console.log(JSON.stringify([Object.keys(o),Object.getPrototypeOf(o)===Object.prototype,o.a,o['__proto__']]));"
        );
        let Ok(out) = std::process::Command::new("node")
            .args(["-e", &harness])
            .output()
        else {
            eprintln!("node is not available; skipping");
            return;
        };
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let back: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(back[0], value(r#"["__proto__","a","b"]"#));
        assert_eq!(back[1], true);
        assert_eq!(back[2], tricky);
        assert_eq!(back[3], "p");
    }
}
