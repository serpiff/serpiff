//! The terminal's tabs and split panes of one session (docs/design.md §27
//! "タブと分割", Issue #959): which shells exist and how they are arranged.
//! Kept in memory by [`TerminalHub`](crate::terminal::TerminalHub) next to the
//! shells themselves; the web sends a whole new layout on every change.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

/// Shells a session may have, over all its tabs.
pub const MAX_SHELLS: usize = 8;
/// Panes (side by side) in one tab.
pub const MAX_PANES: usize = 4;
/// How far the `sizes` of a tab may be from summing to 1 (a JSON round trip of
/// a few decimals does not sum exactly).
const SIZES_TOLERANCE: f64 = 1e-3;

/// One tab: 1 to [`MAX_PANES`] panes side by side, one shell each.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tab {
    pub id: String,
    /// Shell ids, left to right.
    pub panes: Vec<String>,
    /// Each pane's share of the width, same order and length as `panes`.
    pub sizes: Vec<f64>,
}

/// The arrangement of a session's shells.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Layout {
    pub tabs: Vec<Tab>,
    #[serde(default)]
    pub active_tab: String,
    /// The focused pane's shell of a tab. A tab may have no entry.
    #[serde(default)]
    pub focused: BTreeMap<String, String>,
}

impl Layout {
    /// What a session without a layout starts with: one tab, one pane.
    pub fn initial() -> Self {
        Layout {
            tabs: vec![Tab {
                id: "t1".into(),
                panes: vec!["s1".into()],
                sizes: vec![1.0],
            }],
            active_tab: "t1".into(),
            focused: BTreeMap::new(),
        }
    }

    /// Every shell id of the layout, in tab and pane order.
    pub fn shells(&self) -> impl Iterator<Item = &str> {
        self.tabs
            .iter()
            .flat_map(|tab| tab.panes.iter().map(String::as_str))
    }

    pub fn contains_shell(&self, shell: &str) -> bool {
        self.shells().any(|s| s == shell)
    }

    /// Checks the shape and limits; the message is for the 400. An empty
    /// `tabs` passes (see below).
    pub fn validate(&self) -> Result<(), String> {
        // No tabs is valid: it is "close everything" (`TerminalHub::put_layout`
        // drops the layout), and nothing else of it is looked at.
        if self.tabs.is_empty() {
            return Ok(());
        }
        let mut tab_ids = HashSet::new();
        let mut shell_ids = HashSet::new();
        for tab in &self.tabs {
            if !valid_id(&tab.id) {
                return Err(format!("invalid tab id: {:?}", tab.id));
            }
            if !tab_ids.insert(tab.id.as_str()) {
                return Err(format!("duplicate tab id: {}", tab.id));
            }
            if tab.panes.is_empty() || tab.panes.len() > MAX_PANES {
                return Err(format!("tab {} must have 1 to {MAX_PANES} panes", tab.id));
            }
            for shell in &tab.panes {
                if !valid_id(shell) {
                    return Err(format!("invalid shell id: {shell:?}"));
                }
                if !shell_ids.insert(shell.as_str()) {
                    return Err(format!("duplicate shell id: {shell}"));
                }
            }
            if tab.sizes.len() != tab.panes.len() {
                return Err(format!("tab {}: sizes and panes differ in length", tab.id));
            }
            if tab.sizes.iter().any(|s| !s.is_finite() || *s <= 0.0) {
                return Err(format!("tab {}: every size must be positive", tab.id));
            }
            if (tab.sizes.iter().sum::<f64>() - 1.0).abs() > SIZES_TOLERANCE {
                return Err(format!("tab {}: sizes must sum to 1", tab.id));
            }
        }
        if shell_ids.len() > MAX_SHELLS {
            return Err(format!("at most {MAX_SHELLS} shells"));
        }
        if !tab_ids.contains(self.active_tab.as_str()) {
            return Err(format!("active_tab {} is not a tab", self.active_tab));
        }
        for (tab_id, shell) in &self.focused {
            let Some(tab) = self.tabs.iter().find(|t| &t.id == tab_id) else {
                return Err(format!("focused: {tab_id} is not a tab"));
            };
            if !tab.panes.contains(shell) {
                return Err(format!("focused: {shell} is not a pane of tab {tab_id}"));
            }
        }
        Ok(())
    }
}

/// `[A-Za-z0-9_-]{1,32}`: a tab id or a shell id.
pub fn valid_id(id: &str) -> bool {
    (1..=32).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(id: &str, panes: &[&str], sizes: &[f64]) -> Tab {
        Tab {
            id: id.into(),
            panes: panes.iter().map(|s| s.to_string()).collect(),
            sizes: sizes.to_vec(),
        }
    }

    fn layout(tabs: Vec<Tab>) -> Layout {
        Layout {
            active_tab: tabs[0].id.clone(),
            tabs,
            focused: BTreeMap::new(),
        }
    }

    #[test]
    fn the_initial_layout_is_valid() {
        assert_eq!(Layout::initial().validate(), Ok(()));
    }

    #[test]
    fn limits_and_duplicates_are_refused() {
        let ok = layout(vec![tab("a", &["x", "y"], &[0.5, 0.5])]);
        assert_eq!(ok.validate(), Ok(()));
        let five = layout(vec![tab("a", &["1", "2", "3", "4", "5"], &[0.2; 5])]);
        assert!(five.validate().is_err());
        let nine = layout(
            (0..9)
                .map(|i| tab(&format!("t{i}"), &[&format!("s{i}")], &[1.0]))
                .collect(),
        );
        assert!(nine.validate().is_err());
        let dup_shell = layout(vec![tab("a", &["x"], &[1.0]), tab("b", &["x"], &[1.0])]);
        assert!(dup_shell.validate().is_err());
        let dup_tab = layout(vec![tab("a", &["x"], &[1.0]), tab("a", &["y"], &[1.0])]);
        assert!(dup_tab.validate().is_err());
        assert!(layout(vec![tab("a b", &["x"], &[1.0])]).validate().is_err());
        assert!(layout(vec![tab("a", &[], &[])]).validate().is_err());
    }

    #[test]
    fn sizes_must_match_and_sum_to_one() {
        assert!(
            layout(vec![tab("a", &["x", "y"], &[1.0])])
                .validate()
                .is_err()
        );
        assert!(
            layout(vec![tab("a", &["x", "y"], &[0.5, 0.6])])
                .validate()
                .is_err()
        );
        assert!(
            layout(vec![tab("a", &["x", "y"], &[1.5, -0.5])])
                .validate()
                .is_err()
        );
        assert!(
            layout(vec![tab("a", &["x", "y"], &[0.0, 1.0])])
                .validate()
                .is_err()
        );
        let thirds = layout(vec![tab("a", &["x", "y", "z"], &[0.333, 0.333, 0.334])]);
        assert_eq!(thirds.validate(), Ok(()));
    }

    #[test]
    fn active_tab_and_focused_must_point_into_the_layout() {
        let mut l = layout(vec![tab("a", &["x"], &[1.0]), tab("b", &["y"], &[1.0])]);
        l.active_tab = "zz".into();
        assert!(l.validate().is_err());
        l.active_tab = "b".into();
        l.focused.insert("a".into(), "x".into());
        assert_eq!(l.validate(), Ok(()));
        l.focused.insert("b".into(), "x".into());
        assert!(l.validate().is_err());
        l.focused.remove("b");
        l.focused.insert("c".into(), "x".into());
        assert!(l.validate().is_err());
    }
}
