//! The steps of the app's view zoom and how the saved `ui_zoom` value maps onto them
//! (docs/design.md §57 「表示の拡大・縮小」). Pure; the app's menu and the server's
//! `ZoomControl` both go through it.

/// The zoom steps, in percent, ascending (Safari's steps cut to 75..=200).
pub const STEPS: [u32; 8] = [75, 85, 100, 115, 125, 150, 175, 200];

/// The zoom with no change; what a missing or unreadable `ui_zoom` means.
pub const DEFAULT: u32 = 100;

/// The step that `percent` stands for: the nearest one, the smaller when two are equally near
/// (so 80 -> 75, 120 -> 115, 107 -> 100, 108 -> 115, 1000 -> 200).
pub fn nearest_step(percent: u32) -> u32 {
    STEPS
        .iter()
        .copied()
        .min_by_key(|step| (step.abs_diff(percent), *step))
        .expect("STEPS is not empty")
}

/// The step the stored `ui_zoom` text stands for: an integer percentage (`"125"`) rounded with
/// [`nearest_step`]; [`DEFAULT`] when there is no value or it is not an integer.
pub fn from_setting(value: Option<&str>) -> u32 {
    value
        .and_then(|v| v.trim().parse::<u32>().ok())
        .map_or(DEFAULT, nearest_step)
}

/// The step above `percent` (itself rounded to a step first); `None` at the top.
pub fn zoom_in(percent: u32) -> Option<u32> {
    let current = nearest_step(percent);
    STEPS.iter().copied().find(|step| *step > current)
}

/// The step below `percent` (itself rounded to a step first); `None` at the bottom.
pub fn zoom_out(percent: u32) -> Option<u32> {
    let current = nearest_step(percent);
    STEPS.iter().copied().rev().find(|step| *step < current)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_in_and_out_move_one_step() {
        assert_eq!(zoom_in(100), Some(115));
        assert_eq!(zoom_in(75), Some(85));
        assert_eq!(zoom_in(175), Some(200));
        assert_eq!(zoom_out(100), Some(85));
        assert_eq!(zoom_out(85), Some(75));
        assert_eq!(zoom_out(200), Some(175));
    }

    #[test]
    fn the_ends_do_not_move() {
        assert_eq!(zoom_in(200), None);
        assert_eq!(zoom_out(75), None);
    }

    #[test]
    fn a_value_between_steps_is_rounded_first() {
        // 110 is nearer 115 than 100; the step is 115, so zooming in goes to 125.
        assert_eq!(nearest_step(110), 115);
        assert_eq!(zoom_in(110), Some(125));
        assert_eq!(zoom_out(110), Some(100));
        // Beyond the ends.
        assert_eq!(nearest_step(0), 75);
        assert_eq!(nearest_step(500), 200);
        assert_eq!(zoom_in(500), None);
        assert_eq!(zoom_out(10), None);
    }

    #[test]
    fn a_tie_rounds_to_the_smaller_step() {
        // Only 80 (75 / 85) and 120 (115 / 125) are exactly in the middle of two steps.
        assert_eq!(nearest_step(80), 75);
        assert_eq!(nearest_step(120), 115);
        // The values around the other midpoints (the midpoints are halves).
        assert_eq!(nearest_step(92), 85);
        assert_eq!(nearest_step(93), 100);
        assert_eq!(nearest_step(107), 100);
        assert_eq!(nearest_step(108), 115);
        assert_eq!(nearest_step(137), 125);
        assert_eq!(nearest_step(138), 150);
        assert_eq!(nearest_step(162), 150);
        assert_eq!(nearest_step(163), 175);
        assert_eq!(nearest_step(187), 175);
        assert_eq!(nearest_step(188), 200);
    }

    #[test]
    fn every_step_is_itself() {
        for step in STEPS {
            assert_eq!(nearest_step(step), step);
            assert_eq!(from_setting(Some(&step.to_string())), step);
        }
    }

    #[test]
    fn the_setting_falls_back_to_the_default() {
        assert_eq!(from_setting(None), DEFAULT);
        assert_eq!(from_setting(Some("")), DEFAULT);
        assert_eq!(from_setting(Some("big")), DEFAULT);
        assert_eq!(from_setting(Some("1.25")), DEFAULT);
        assert_eq!(from_setting(Some("-125")), DEFAULT);
        assert_eq!(from_setting(Some("125%")), DEFAULT);
        assert_eq!(from_setting(Some("99999999999999")), DEFAULT);
    }

    #[test]
    fn the_setting_is_rounded_to_a_step() {
        assert_eq!(from_setting(Some("120")), 115);
        assert_eq!(from_setting(Some(" 150 ")), 150);
        assert_eq!(from_setting(Some("0")), 75);
        assert_eq!(from_setting(Some("4000")), 200);
    }
}
