//! Which diff rows accept a line comment (docs/design.md §16 "配置"): a Rust
//! port of `web/src/lib/comments.ts`'s `commentableRows`, which must keep
//! giving the same answer — the rows sent to `claude` are these, and a
//! comment that comes back is only kept if it lands on one of them.

use std::collections::BTreeMap;

use crate::diff::{DiffRow, RowKind};

/// Context lines kept around each change — git's own `-U3`, which is also
/// the range GitHub accepts comments on. Same as the web's `CONTEXT`
/// (`web/src/lib/hunks.ts`).
pub const CONTEXT: usize = 3;

/// Which side(s) of a row accept a comment: `right` covers
/// added/context/modified/whitespace lines, `left` removed/modified/
/// whitespace ones (never a context line's left half).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommentableSides {
    pub left: bool,
    pub right: bool,
}

/// Every row that accepts a comment on at least one side, keyed by row
/// index: the non-`context` rows and the [`CONTEXT`] rows around them. A
/// strict subset of what the web leaves unfolded — see the TypeScript
/// original's doc for why.
pub fn commentable_rows(rows: &[DiffRow]) -> BTreeMap<usize, CommentableSides> {
    let n = rows.len();
    let mut visible = vec![false; n];
    for (i, row) in rows.iter().enumerate() {
        // A `Context` pair split by `split_mismatched_pairs` (#1498) is a
        // context line to git, so it is no origin of the ±3 range either.
        if row.kind == RowKind::Context || row.split_context {
            continue;
        }
        let lo = i.saturating_sub(CONTEXT);
        let hi = (i + CONTEXT).min(n - 1);
        for v in &mut visible[lo..=hi] {
            *v = true;
        }
    }
    let mut result = BTreeMap::new();
    for (i, row) in rows.iter().enumerate() {
        if !visible[i] {
            continue;
        }
        let left = matches!(
            row.kind,
            RowKind::Removed | RowKind::Modified | RowKind::Whitespace
        ) && row.left.is_some();
        let right = matches!(
            row.kind,
            RowKind::Added | RowKind::Context | RowKind::Modified | RowKind::Whitespace
        ) && row.right.is_some();
        if left || right {
            result.insert(i, CommentableSides { left, right });
        }
    }
    result
}

/// Splits [`commentable_rows`]'s keys into hunks: maximal runs of
/// consecutive row indices. Whatever falls between two hunks is not sent,
/// and a comment range may not span a gap.
pub fn hunks(rows: &[DiffRow]) -> Vec<std::ops::RangeInclusive<usize>> {
    let mut out: Vec<std::ops::RangeInclusive<usize>> = Vec::new();
    for &i in commentable_rows(rows).keys() {
        match out.last_mut() {
            Some(last) if *last.end() + 1 == i => *last = *last.start()..=i,
            _ => out.push(i..=i),
        }
    }
    out
}

#[cfg(test)]
pub(crate) mod test_rows {
    use crate::diff::{DiffRow, Line, RowKind};

    fn line(n: u32, t: &str) -> Option<Line> {
        Some(Line {
            number: n,
            text: t.to_string(),
        })
    }

    pub fn context(l: u32, r: u32) -> DiffRow {
        DiffRow {
            left: line(l, "ctx"),
            right: line(r, "ctx"),
            kind: RowKind::Context,
            split_context: false,
        }
    }
    pub fn added(r: u32) -> DiffRow {
        DiffRow {
            left: None,
            right: line(r, "added"),
            kind: RowKind::Added,
            split_context: false,
        }
    }
    pub fn removed(l: u32) -> DiffRow {
        DiffRow {
            left: line(l, "removed"),
            right: None,
            kind: RowKind::Removed,
            split_context: false,
        }
    }
    pub fn modified(l: u32, r: u32) -> DiffRow {
        DiffRow {
            left: line(l, "old"),
            right: line(r, "new"),
            kind: RowKind::Modified,
            split_context: false,
        }
    }
    pub fn whitespace(l: u32, r: u32) -> DiffRow {
        DiffRow {
            left: line(l, "  x"),
            right: line(r, "    x"),
            kind: RowKind::Whitespace,
            split_context: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_rows::*;
    use super::*;

    #[test]
    fn empty_and_all_context_rows_have_nothing_commentable() {
        assert!(commentable_rows(&[]).is_empty());
        let rows: Vec<_> = (1..=10).map(|n| context(n, n)).collect();
        assert!(commentable_rows(&rows).is_empty());
        assert!(hunks(&rows).is_empty());
    }

    #[test]
    fn three_context_rows_around_a_change_are_commentable_and_the_rest_are_not() {
        // 10 context, 1 added, 10 context: rows 7..=13 (3 before, the add, 3 after).
        let mut rows: Vec<_> = (1..=10).map(|n| context(n, n)).collect();
        rows.push(added(11));
        rows.extend((11..=20).map(|n| context(n, n + 1)));
        let map = commentable_rows(&rows);
        let keys: Vec<usize> = map.keys().copied().collect();
        assert_eq!(keys, vec![7, 8, 9, 10, 11, 12, 13]);
        // A context row: right only.
        assert_eq!(
            map[&8],
            CommentableSides {
                left: false,
                right: true
            }
        );
        // The added row: right only.
        assert_eq!(
            map[&10],
            CommentableSides {
                left: false,
                right: true
            }
        );
        assert_eq!(hunks(&rows), vec![7..=13]);
    }

    #[test]
    fn a_split_context_pair_is_no_origin_of_the_range() {
        let mut moved = (removed(11), added(11));
        moved.0.split_context = true;
        moved.1.split_context = true;
        // 10 context, a split Context pair, 10 context: nothing is a change.
        let mut rows: Vec<_> = (1..=10).map(|n| context(n, n)).collect();
        rows.push(moved.0.clone());
        rows.push(moved.1.clone());
        rows.extend((12..=21).map(|n| context(n, n)));
        assert!(commentable_rows(&rows).is_empty());
        // Next to a real change it is commentable as a removed / added row.
        let mut rows: Vec<_> = (1..=10).map(|n| context(n, n)).collect();
        rows.push(moved.0);
        rows.push(moved.1);
        rows.push(added(12));
        rows.extend((13..=22).map(|n| context(n, n)));
        let keys: Vec<usize> = commentable_rows(&rows).keys().copied().collect();
        // Origin is row 12 only: rows 9..=15.
        assert_eq!(keys, vec![9, 10, 11, 12, 13, 14, 15]);
    }

    #[test]
    fn removed_is_left_only_and_modified_and_whitespace_are_both_sides() {
        let rows = vec![removed(1), modified(2, 1), whitespace(3, 2)];
        let map = commentable_rows(&rows);
        assert_eq!(
            map[&0],
            CommentableSides {
                left: true,
                right: false
            }
        );
        assert_eq!(
            map[&1],
            CommentableSides {
                left: true,
                right: true
            }
        );
        assert_eq!(
            map[&2],
            CommentableSides {
                left: true,
                right: true
            }
        );
    }

    #[test]
    fn two_changes_more_than_seven_rows_apart_make_two_hunks() {
        // change at row 0, then 10 context rows, then a change at row 11.
        let mut rows = vec![added(1)];
        rows.extend((1..=10).map(|n| context(n, n + 1)));
        rows.push(added(12));
        // rows 0..=3 visible from the first, 8..=11 from the second; 4..=7 are not.
        assert_eq!(hunks(&rows), vec![0..=3, 8..=11]);
        // Seven rows apart exactly (3 + 1 + 3): the two windows touch -> one hunk.
        let mut rows = vec![added(1)];
        rows.extend((1..=6).map(|n| context(n, n + 1)));
        rows.push(added(8));
        assert_eq!(hunks(&rows), vec![0..=7]);
    }
}
