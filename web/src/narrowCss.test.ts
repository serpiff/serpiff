// The narrow screen's CSS-only rules (docs/design.md §92) are keyed on `<html data-narrow>`; happy-dom applies no stylesheet, so these
// only guard that the rules are there and keep their point.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = (p: string) => readFileSync(p, 'utf8');

describe('the review dialog sheet', () => {
  const dialog = css('src/components/ReviewDialog/ReviewDialog.module.css');
  it('is full screen: fixed, 100dvh, no radius', () => {
    const rule = dialog.match(/:root\[data-narrow\]\) \.dialog \{([^}]*)\}/)![1]!;
    expect(rule).toMatch(/position: fixed/);
    expect(rule).toMatch(/top: var\(--vv-top, 0px\)/);
    expect(rule).toMatch(/height: var\(--vvh, 100dvh\)/);
    expect(rule).toMatch(/border-radius: 0/);
    expect(rule).toMatch(/max-width: none/);
  });
  it('keeps Submit at the bottom of the scrolling sheet, 44px, with no Cmd+Enter hint', () => {
    expect(dialog).toMatch(/:root\[data-narrow\]\) \.actions \{[^}]*position: sticky/);
    expect(dialog).toMatch(/:root\[data-narrow\]\) \.actions button \{[^}]*min-height: 44px/);
    expect(dialog).toMatch(/:root\[data-narrow\]\) \.kbdHint \{[^}]*display: none/);
  });
});

describe('the review dialog\'s tap areas', () => {
  it('widens only the header cross, not Submit or the kind picker', () => {
    const dialog = css('src/components/ReviewDialog/ReviewDialog.module.css');
    expect(dialog).toMatch(/\.dialog > :first-child button\[data-size\]::after/);
    expect(dialog).not.toMatch(/\.dialog button\[data-size\]/);
  });
});

describe('the comment editor and the thread cards', () => {
  const comment = css('src/components/DiffView/Comment.module.css');
  it('sends with 44px buttons and no keyboard hint', () => {
    expect(comment).toMatch(/:root\[data-narrow\]\) \.ebar button \{[^}]*min-height: 44px/);
    expect(comment).toMatch(/:root\[data-narrow\]\) \.ebarHint \{[^}]*display: none/);
  });
  it('gives a card\'s footer buttons 44px and its icon buttons a vertical-only tap area (side by side, so no overlap)', () => {
    expect(comment).toMatch(/:root\[data-narrow\]\) \.tfootButtons button,\s*:global\(:root\[data-narrow\]\) \.summary > button \{[^}]*min-height: 44px/);
    expect(comment).toMatch(/:root\[data-narrow\]\) \.cact button\[data-size\]::after \{[^}]*inset: -8px 0;/);
    expect(comment).not.toMatch(/\.card button/);
  });

});

describe('the peek heading\'s tap areas', () => {
  it('grows the icon buttons up and down only, so they cover neither each other nor the Viewed checkbox', () => {
    const peek = css('src/components/DiffView/PeekPanel.module.css');
    expect(peek).toMatch(/:root\[data-narrow\]\) \.header button\[data-size\]::after \{[^}]*inset: -4px 0;/);
  });
});

describe('no cursor line on the narrow screen', () => {
  it('hides the unit cursor bar, the folded row\'s and the file header\'s, and leaves the comment range alone', () => {
    const split = css('src/components/DiffView/SplitDiff.module.css');
    expect(split).toMatch(/:root\[data-narrow\]\) \.currentBar \{[^}]*display: none/);
    expect(split).toMatch(/:root\[data-narrow\]\) \.foldRowCurrent \{[^}]*box-shadow: none/);
    expect(split).not.toMatch(/:root\[data-narrow\]\) \.numRange/);
    expect(css('src/components/DiffView/FileHeader.module.css')).toMatch(/:root\[data-narrow\]\) \.current \.headerRow::before \{[^}]*display: none/);
  });
});

describe('the selection bar\'s Comment', () => {
  it('is the shared primary Button, its tap area growing up and down only', () => {
    const tsx = css('src/components/DiffView/NarrowSelectionBar.tsx');
    expect(tsx).toMatch(/<Button variant="primary"/);
    expect(css('src/components/DiffView/NarrowSelectionBar.module.css')).toMatch(/\.comment::after \{[^}]*top: -8px;[^}]*bottom: -8px;/);
  });
});

describe('the PR search page\'s input', () => {
  it('is 16px on the narrow screen, so iOS Safari does not zoom into it', () => {
    const query = css('src/components/NewSessionForm/PickerQueryForm.module.css');
    expect(query).toMatch(/:root\[data-narrow\]\) \.formNarrow \.input \{[^}]*font-size: 16px/);
  });
});

describe('the safe-area insets (docs/design.md §95)', () => {
  const rule = (file: string, selector: RegExp) => css(`src/components/${file}.module.css`).match(selector)![1]!;
  it('draws the page to the screen\'s edges', () => {
    expect(readFileSync('index.html', 'utf8')).toMatch(/name="viewport" content="[^"]*viewport-fit=cover/);
  });
  it('pads .app by the four insets', () => {
    expect(css('src/App.module.css').match(/\.app \{([^}]*)\}/)![1]).toMatch(
      /padding: env\(safe-area-inset-top\) env\(safe-area-inset-right\) env\(safe-area-inset-bottom\) env\(safe-area-inset-left\)/,
    );
  });
  it('lets the three narrow sheets follow the keyboard (top, height) and take the insets as padding, once', () => {
    const sheets = [
      ['ReviewDialog/ReviewDialog', /:root\[data-narrow\]\) \.dialog \{([^}]*)\}/],
      ['NewSessionForm/NarrowNewSessionSheet', /:root\[data-narrow\]\) \.sheet \{([^}]*)\}/],
      ['ReviewRequests/ReviewRequestsDialog', /:root\[data-narrow\]\) \.dialog \{([^}]*)\}/],
    ] as const;
    for (const [file, selector] of sheets) {
      const r = rule(file, selector);
      expect(r, file).toMatch(/top: var\(--vv-top, 0px\)/);
      expect(r, file).toMatch(/height: var\(--vvh, 100dvh\)/);
      expect(r, file).toMatch(/padding: calc\(12px \+ env\(safe-area-inset-top\)\) calc\(16px \+ env\(safe-area-inset-right\)\)/);
      expect(r, file).toMatch(/calc\(16px \+ env\(safe-area-inset-left\)\);/);
    }
    // The review dialog's Submit row carries the bottom inset (the sheet has none), and sticks to the sheet's bottom edge.
    expect(rule('ReviewDialog/ReviewDialog', /:root\[data-narrow\]\) \.dialog \{([^}]*)\}/)).toMatch(/env\(safe-area-inset-right\)\) 0 calc/);
    const actions = rule('ReviewDialog/ReviewDialog', /:root\[data-narrow\]\) \.actions \{([^}]*)\}/);
    expect(actions).toMatch(/bottom: 0;/);
    expect(actions).toMatch(/padding: 8px 0 calc\(12px \+ env\(safe-area-inset-bottom\)\)/);
    for (const [file, selector] of sheets.slice(1)) {
      expect(rule(file, selector), file).toMatch(/env\(safe-area-inset-right\)\) calc\(12px \+ env\(safe-area-inset-bottom\)\)/);
    }
  });
  it('keeps the other fixed parts that touch an edge out of the insets', () => {
    expect(rule('DiffView/NarrowHeaderBar', /\.sheet \{([^}]*)\}/)).toMatch(/padding: env\(safe-area-inset-top\) env\(safe-area-inset-right\) env\(safe-area-inset-bottom\) env\(safe-area-inset-left\)/);
    expect(rule('ConsentGate/ConsentScreen', /\.screen \{([^}]*)\}/)).toMatch(/padding: env\(safe-area-inset-top\) env\(safe-area-inset-right\) env\(safe-area-inset-bottom\) env\(safe-area-inset-left\)/);
    expect(rule('Onboarding/Onboarding', /\.screen \{([^}]*)\}/)).toMatch(/padding: env\(safe-area-inset-top\) env\(safe-area-inset-right\) env\(safe-area-inset-bottom\) env\(safe-area-inset-left\)/);
    expect(rule('ConsentGate/ConsentOtherWindowNotice', /\.screen \{([^}]*)\}/)).toMatch(/padding: max\(24px, env\(safe-area-inset-top\)\) max\(24px, env\(safe-area-inset-right\)\) max\(24px, env\(safe-area-inset-bottom\)\) max\(24px, env\(safe-area-inset-left\)\)/);
    expect(rule('Dialog/Dialog', /\.backdrop \{([^}]*)\}/)).toMatch(/padding: max\(24px, env\(safe-area-inset-top\)\) max\(24px, env\(safe-area-inset-right\)\) max\(24px, env\(safe-area-inset-bottom\)\) max\(24px, env\(safe-area-inset-left\)\)/);
    const band = rule('PwaInstallBand/PwaInstallBand', /\.band \{([^}]*)\}/);
    expect(band).toMatch(/top: calc\(8px \+ env\(safe-area-inset-top\)\)/);
    expect(band).toMatch(/left: calc\(8px \+ env\(safe-area-inset-left\)\)/);
    expect(band).toMatch(/right: calc\(8px \+ env\(safe-area-inset-right\)\)/);
    const toast = rule('Toast/Toast', /\.stack \{([^}]*)\}/);
    expect(toast).toMatch(/right: calc\(16px \+ env\(safe-area-inset-right\)\)/);
    expect(toast).toMatch(/bottom: calc\(16px \+ env\(safe-area-inset-bottom\)\)/);
    expect(rule('PairingScreen/PairingScreen', /\.screen \{([^}]*)\}/)).toMatch(/max\(16px, env\(safe-area-inset-right\)\) max\(24px, env\(safe-area-inset-bottom\)\) max\(16px, env\(safe-area-inset-left\)\)/);
  });
  it('leaves the loading curtain alone', () => {
    expect(css('src/components/LoadingOverlay/LoadingOverlay.module.css')).not.toContain('safe-area');
  });
});

describe('the iPad window controls (docs/design.md §95)', () => {
  const left = /--window-controls-left\)/;
  it('defines the room once, and leaves it at the left of the rows on the top edge', () => {
    expect(css('src/index.css')).toMatch(/--window-controls-left: 72px;/);
    expect(css('src/components/DiffView/DiffView.module.css').match(/:root\[data-window-controls\]\) \.headerBar \{([^}]*)\}/)![1]).toMatch(
      /padding-left: var\(--window-controls-left\);/,
    );
    const bar = css('src/components/DiffView/NarrowHeaderBar.module.css');
    expect(bar.match(/:root\[data-window-controls\]\) \.bar \{([^}]*)\}/)![1]).toMatch(/padding-left: var\(--window-controls-left\);/);
    expect(bar.match(/:root\[data-window-controls\]\) \.sheetHead \{([^}]*)\}/)![1]).toMatch(/padding-left: var\(--window-controls-left\);/);
  });
  it('gives the three narrow sheets\' heading rows the room, the sheet\'s own 16px counted', () => {
    const sheets = [
      ['ReviewDialog/ReviewDialog', 'dialog'],
      ['NewSessionForm/NarrowNewSessionSheet', 'sheet'],
      ['ReviewRequests/ReviewRequestsDialog', 'dialog'],
    ] as const;
    for (const [file, cls] of sheets) {
      const m = css(`src/components/${file}.module.css`).match(new RegExp(`:root\\[data-window-controls\\]\\[data-narrow\\]\\) \\.${cls} > :first-child \\{([^}]*)\\}`));
      expect(m![1], file).toMatch(/padding-left: calc\(var\(--window-controls-left\) - 16px\);/);
      expect(m![1], file).toMatch(left);
    }
  });
});

describe('the narrow header\'s Review button', () => {
  it('is framed 36px tall inside the 44px bar, its tap area still 44px', () => {
    const bar = css('src/components/DiffView/NarrowHeaderBar.module.css');
    expect(bar).toMatch(/\.bar \.reviewTap \{[^}]*min-height: 36px/);
    expect(bar).toMatch(/\.bar \.reviewTap::after \{[^}]*inset: -4px 0;/);
    expect(css('src/components/DiffView/NarrowHeaderBar.tsx')).toMatch(/styles\.reviewTap/);
  });
});
