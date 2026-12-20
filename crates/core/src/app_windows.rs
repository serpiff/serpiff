//! The app's open windows kept across launches (docs/design.md §89 「覚えておく枠と mode」): the
//! labels of the slots (`main` / `second`) and the mode each shows, stored in the `app_windows`
//! setting as JSON. Pure, so it is tested without a window.

use serde::{Deserialize, Serialize};

/// The first slot's label (the first window, and the one that is created when none is open).
pub const LABEL_MAIN: &str = "main";
/// The second slot's label.
pub const LABEL_SECOND: &str = "second";

/// The mode a window shows (the web's `appMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WindowMode {
    Review,
    Develop,
}

impl WindowMode {
    /// The value as the URL's `?mode=` and the commands carry it.
    pub fn as_str(self) -> &'static str {
        match self {
            WindowMode::Review => "review",
            WindowMode::Develop => "develop",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "review" => Some(WindowMode::Review),
            "develop" => Some(WindowMode::Develop),
            _ => None,
        }
    }

    /// The other mode.
    pub fn other(self) -> Self {
        match self {
            WindowMode::Review => WindowMode::Develop,
            WindowMode::Develop => WindowMode::Review,
        }
    }
}

/// One open window of the saved set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedWindow {
    pub label: String,
    pub mode: WindowMode,
}

/// The set to start with, from the saved text: both windows, `main` first, only when the text is
/// valid JSON holding exactly the two slots (each once). Anything else (no row, a broken value,
/// one window) is `None`, and the app starts with the one window it always had.
pub fn parse(saved: Option<&str>) -> Option<[SavedWindow; 2]> {
    let list: Vec<SavedWindow> = serde_json::from_str(saved?).ok()?;
    let [a, b] = <[SavedWindow; 2]>::try_from(list).ok()?;
    let (main, second) = if a.label == LABEL_MAIN && b.label == LABEL_SECOND {
        (a, b)
    } else if a.label == LABEL_SECOND && b.label == LABEL_MAIN {
        (b, a)
    } else {
        return None;
    };
    Some([main, second])
}

/// The text to store for the open windows `open` (`main` first). `None` when fewer than two are
/// open: the row is removed then.
pub fn to_setting(open: &[SavedWindow]) -> Option<String> {
    if open.len() < 2 {
        return None;
    }
    serde_json::to_string(open).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(label: &str, mode: WindowMode) -> SavedWindow {
        SavedWindow {
            label: label.to_string(),
            mode,
        }
    }

    #[test]
    fn two_windows_round_trip_in_the_documented_shape() {
        let open = [
            w("main", WindowMode::Review),
            w("second", WindowMode::Develop),
        ];
        let text = to_setting(&open).unwrap();
        assert_eq!(
            text,
            r#"[{"label":"main","mode":"review"},{"label":"second","mode":"develop"}]"#
        );
        assert_eq!(parse(Some(&text)), Some(open));
    }

    #[test]
    fn fewer_than_two_windows_store_nothing() {
        assert_eq!(to_setting(&[]), None);
        assert_eq!(to_setting(&[w("main", WindowMode::Review)]), None);
    }

    #[test]
    fn the_order_is_normalised_to_main_first() {
        let text = r#"[{"label":"second","mode":"review"},{"label":"main","mode":"develop"}]"#;
        let [main, second] = parse(Some(text)).unwrap();
        assert_eq!(main, w("main", WindowMode::Develop));
        assert_eq!(second, w("second", WindowMode::Review));
    }

    #[test]
    fn anything_but_the_two_slots_starts_with_one_window() {
        assert_eq!(parse(None), None);
        assert_eq!(parse(Some("not json")), None);
        assert_eq!(parse(Some("[]")), None);
        assert_eq!(parse(Some(r#"[{"label":"main","mode":"review"}]"#)), None);
        let twice = r#"[{"label":"main","mode":"review"},{"label":"main","mode":"develop"}]"#;
        assert_eq!(parse(Some(twice)), None);
        let odd = r#"[{"label":"main","mode":"x"},{"label":"second","mode":"develop"}]"#;
        assert_eq!(parse(Some(odd)), None);
    }

    #[test]
    fn modes_parse_and_flip() {
        assert_eq!(WindowMode::parse("develop"), Some(WindowMode::Develop));
        assert_eq!(WindowMode::parse("other"), None);
        assert_eq!(WindowMode::Review.other(), WindowMode::Develop);
        assert_eq!(WindowMode::Develop.as_str(), "develop");
    }
}
