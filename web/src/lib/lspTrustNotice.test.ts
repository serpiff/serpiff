import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LspStatusResponse, SetupInfo } from '../api/types';
import {
  couldShowLspTrustChipFor,
  lspTrustAuthor,
  lspTrustChipText,
  lspTrustDescription,
  lspTrustHeading,
  lspTrustProgressVerb,
  untrustedLspLanguages,
  type LspTrustNoticeLanguage,
} from './lspTrustNotice';
import { translator } from '../i18n';

const t = translator('en');

function setupInfo(overrides: Partial<SetupInfo['languages']> = {}): SetupInfo {
  return {
    ready: true,
    git: { state: 'ok', version: '2.55.0' },
    gh: { state: 'ok', version: '2.101.0', token_source: 'gh' },
    languages: {
      rust: {
        state: 'ok',
        version: '1.98.1',
        command: 'rust-analyzer',
        name: 'Rust',
        server: 'rust-analyzer',
        install_command: 'rustup component add rust-analyzer',
        install_supported: true,
        missing_reason: null,
        expired: false,
      },
      go: {
        state: 'ok',
        version: 'v0.23.0',
        command: 'gopls',
        name: 'Go',
        server: 'gopls',
        install_command: 'go install golang.org/x/tools/gopls@latest',
        install_supported: true,
        missing_reason: null,
        expired: false,
      },
      kotlin: {
        state: 'ok',
        version: '263.4702.0-EAP',
        command: 'kotlin-lsp',
        name: 'Kotlin',
        server: 'kotlin-lsp',
        install_command: 'brew install --cask kotlin-lsp',
        install_supported: false,
        missing_reason: null,
        expired: false,
      },
      ...overrides,
    },
    lsp_enabled: true,
  };
}

function lspStatus(overrides: Partial<LspStatusResponse['languages']> = {}): LspStatusResponse {
  return {
    enabled: true,
    languages: {
      rust: { enabled: true, state: 'untrusted', reason: null, extensions: ['rs'] },
      go: { enabled: true, state: 'off', reason: null, extensions: ['go'] },
      kotlin: { enabled: true, state: 'off', reason: null, extensions: ['kt', 'kts'] },
      ...overrides,
    },
  };
}

describe('untrustedLspLanguages', () => {
  it('is empty while setup or lsp/status has not loaded yet', () => {
    expect(untrustedLspLanguages(undefined, lspStatus(), ['a.rs'], false)).toEqual([]);
    expect(untrustedLspLanguages(setupInfo(), undefined, ['a.rs'], false)).toEqual([]);
  });

  // docs/design.md §96: `setup` is not read over remote access, so lsp/status alone decides (the name falls back to the display name of the id).
  describe('over remote access', () => {
    afterEach(() => vi.unstubAllGlobals());
    it('reports an untrusted language without setup', () => {
      vi.stubGlobal('location', { hostname: 'mac.tail1234.ts.net' });
      expect(untrustedLspLanguages(undefined, lspStatus(), ['a.rs'], false)).toEqual([{ id: 'rust', name: 'Rust', server: 'rust', state: 'untrusted' }]);
      expect(couldShowLspTrustChipFor(undefined, lspStatus(), ['a.rs'], 'rust')).toBe(true);
      expect(untrustedLspLanguages(undefined, undefined, ['a.rs'], false)).toEqual([]);
    });
  });

  it('is empty when kept off, regardless of everything else', () => {
    expect(untrustedLspLanguages(setupInfo(), lspStatus(), ['a.rs'], true)).toEqual([]);
  });

  it('reports an untrusted language whose extension is among the changed files', () => {
    const result = untrustedLspLanguages(setupInfo(), lspStatus(), ['a.rs', 'b.go'], false);
    expect(result).toEqual([{ id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' }]);
  });

  it('is empty when no changed file has that language\'s extension', () => {
    const result = untrustedLspLanguages(setupInfo(), lspStatus(), ['b.go', 'README.md'], false);
    expect(result).toEqual([]);
  });

  it('is empty when no language is untrusted', () => {
    const result = untrustedLspLanguages(
      setupInfo(),
      lspStatus({ rust: { enabled: true, state: 'ready', reason: null, extensions: ['rs'] } }),
      ['a.rs'],
      false,
    );
    expect(result).toEqual([]);
  });

  it('is empty when the untrusted language is disabled per lsp/status', () => {
    const result = untrustedLspLanguages(
      setupInfo(),
      lspStatus({ rust: { enabled: false, state: 'untrusted', reason: null, extensions: ['rs'] } }),
      ['a.rs'],
      false,
    );
    expect(result).toEqual([]);
  });

  // -- setup gate (Issue #164 review "c4") ---------------------------------

  it('is empty when the language server itself is missing per setup, even though untrusted', () => {
    const result = untrustedLspLanguages(
      setupInfo({
        rust: {
          state: 'missing',
          version: null,
          command: 'rust-analyzer',
          name: 'Rust',
          server: 'rust-analyzer',
          install_command: 'rustup component add rust-analyzer',
          install_supported: true,
          missing_reason: null,
          expired: false,
        },
      }),
      lspStatus(),
      ['a.rs'],
      false,
    );
    expect(result).toEqual([]);
  });

  it('is empty when the language server is too_old per setup, even though untrusted', () => {
    const result = untrustedLspLanguages(
      setupInfo({
        rust: {
          state: 'too_old',
          version: '1.0.0',
          command: 'rust-analyzer',
          name: 'Rust',
          server: 'rust-analyzer',
          install_command: 'rustup component add rust-analyzer',
          install_supported: true,
          missing_reason: null,
          expired: false,
        },
      }),
      lspStatus(),
      ['a.rs'],
      false,
    );
    expect(result).toEqual([]);
  });

  it('still reports the language once setup catches up to ok', () => {
    // Same as the two tests above, but confirms the gate is specifically
    // `missing`/`too_old`, not e.g. "not reported at all" — an `ok` setup
    // entry (the ordinary case) must not be excluded.
    const result = untrustedLspLanguages(setupInfo(), lspStatus(), ['a.rs'], false);
    expect(result).toEqual([{ id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' }]);
  });

  // -- keepActive (Issue #164 stage 2, mirroring lspSetupNotice.ts's own) --

  it('keeps a no-longer-untrusted language visible, with its real state, when its id is in keepActive', () => {
    // Trust was just granted (`POST .../trust` succeeded); `lsp/status` now
    // reports `starting`, not `untrusted` — but the id is still in
    // `keepActive` (an active `lib/lspTrust.ts` state), so it must keep
    // showing, with its REAL current state.
    const result = untrustedLspLanguages(
      setupInfo(),
      lspStatus({ rust: { enabled: true, state: 'starting', reason: null, extensions: ['rs'] } }),
      ['a.rs'],
      false,
      new Set(['rust']),
    );
    expect(result).toEqual([{ id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'starting' }]);
  });

  it('still excludes a keepActive language with no changed file of its own', () => {
    const result = untrustedLspLanguages(
      setupInfo(),
      lspStatus({ rust: { enabled: true, state: 'starting', reason: null, extensions: ['rs'] } }),
      ['b.go'],
      false,
      new Set(['rust']),
    );
    expect(result).toEqual([]);
  });

  it('still excludes a keepActive language disabled per lsp/status', () => {
    const result = untrustedLspLanguages(
      setupInfo(),
      lspStatus({ rust: { enabled: false, state: 'starting', reason: null, extensions: ['rs'] } }),
      ['a.rs'],
      false,
      new Set(['rust']),
    );
    expect(result).toEqual([]);
  });

  it('is still empty when kept off, even for a keepActive language', () => {
    const result = untrustedLspLanguages(
      setupInfo(),
      lspStatus({ rust: { enabled: true, state: 'starting', reason: null, extensions: ['rs'] } }),
      ['a.rs'],
      true,
      new Set(['rust']),
    );
    expect(result).toEqual([]);
  });

  // -- Kotlin (Issue #245 stage 3) -----------------------------------------

  it('reports an untrusted Kotlin the same way it reports Rust', () => {
    const result = untrustedLspLanguages(
      setupInfo(),
      lspStatus({ kotlin: { enabled: true, state: 'untrusted', reason: null, extensions: ['kt', 'kts'] } }),
      ['a.kt'],
      false,
    );
    expect(result).toEqual([{ id: 'kotlin', name: 'Kotlin', server: 'kotlin-lsp', state: 'untrusted' }]);
  });

  it('reports both Rust and Kotlin, sorted by id, when both are untrusted at once', () => {
    const result = untrustedLspLanguages(
      setupInfo(),
      lspStatus({
        rust: { enabled: true, state: 'untrusted', reason: null, extensions: ['rs'] },
        kotlin: { enabled: true, state: 'untrusted', reason: null, extensions: ['kt', 'kts'] },
      }),
      ['a.rs', 'a.kt'],
      false,
    );
    expect(result).toEqual([
      { id: 'kotlin', name: 'Kotlin', server: 'kotlin-lsp', state: 'untrusted' },
      { id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' },
    ]);
  });
});

describe('couldShowLspTrustChipFor', () => {
  it('is true in the ordinary case: eligible', () => {
    expect(couldShowLspTrustChipFor(setupInfo(), lspStatus(), ['a.rs'], 'rust')).toBe(true);
  });

  // -- Issue #164 review "n2": the language's OWN server is
  // missing/too_old — excluded from the trust chip regardless of whether
  // its install suggestion was separately dismissed. ----------------------

  it('is false when the language itself is missing and its install suggestion is NOT dismissed', () => {
    // Not dismissed means the header shows the INSTALL chip for it instead.
    const setup = setupInfo({
      rust: {
        state: 'missing',
        version: null,
        command: 'rust-analyzer',
        name: 'Rust',
        server: 'rust-analyzer',
        install_command: 'rustup component add rust-analyzer',
        install_supported: true,
        missing_reason: null,
        expired: false,
      },
    });
    expect(couldShowLspTrustChipFor(setup, lspStatus(), ['a.rs'], 'rust')).toBe(false);
  });

  it('is still false when the language itself is missing EVEN IF its install suggestion was dismissed', () => {
    // `untrustedLspLanguages`'s own "c4" gate excludes a missing/too_old
    // language regardless of the dismissal, so this stays `false`.
    const setup = setupInfo({
      rust: {
        state: 'missing',
        version: null,
        command: 'rust-analyzer',
        name: 'Rust',
        server: 'rust-analyzer',
        install_command: 'rustup component add rust-analyzer',
        install_supported: true,
        missing_reason: null,
        expired: false,
      },
    });
    expect(couldShowLspTrustChipFor(setup, lspStatus(), ['a.rs'], 'rust')).toBe(false);
  });

  it('is true once setup catches up to ok', () => {
    // Confirms the "n2" gate is specifically about `setup`'s own state — an
    // `ok` setup entry must not be excluded.
    expect(couldShowLspTrustChipFor(setupInfo(), lspStatus(), ['a.rs'], 'rust')).toBe(true);
  });

  // -- Issue #246 stage 3 review "m1": a DIFFERENT language's install
  // suggestion no longer hides this language's trust chip (the two show
  // side by side). --------------------------------------------------------

  it('is true while another language is missing its server', () => {
    const setup = setupInfo({
      swift: {
        state: 'missing',
        version: null,
        command: 'sourcekit-lsp',
        name: 'Swift',
        server: 'sourcekit-lsp',
        install_command: 'xcode-select --install',
        install_supported: false,
        missing_reason: null,
        expired: false,
      },
    });
    expect(couldShowLspTrustChipFor(setup, lspStatus(), ['a.rs', 'b.swift'], 'rust')).toBe(true);
  });

  // -- Ordinary exclusions `untrustedLspLanguages` already covers ---------

  it('is false when the language is not actually untrusted', () => {
    expect(
      couldShowLspTrustChipFor(
        setupInfo(),
        lspStatus({ rust: { enabled: true, state: 'ready', reason: null, extensions: ['rs'] } }),
        ['a.rs'],
        'rust',
      ),
    ).toBe(false);
  });

  it('is false when no changed file has that language\'s extension', () => {
    expect(couldShowLspTrustChipFor(setupInfo(), lspStatus(), ['b.go'], 'rust')).toBe(false);
  });
});

const RUST_UNTRUSTED: LspTrustNoticeLanguage = {
  id: 'rust',
  name: 'Rust',
  server: 'rust-analyzer',
  state: 'untrusted',
};

const KOTLIN_UNTRUSTED: LspTrustNoticeLanguage = {
  id: 'kotlin',
  name: 'Kotlin',
  server: 'kotlin-lsp',
  state: 'untrusted',
};

const SWIFT_UNTRUSTED: LspTrustNoticeLanguage = {
  id: 'swift',
  name: 'Swift',
  server: 'sourcekit-lsp',
  state: 'untrusted',
};

const JAVA_UNTRUSTED: LspTrustNoticeLanguage = {
  id: 'java',
  name: 'Java',
  server: 'jdtls',
  state: 'untrusted',
};

const CSHARP_UNTRUSTED: LspTrustNoticeLanguage = {
  id: 'csharp',
  name: 'C#',
  server: 'Roslyn',
  state: 'untrusted',
};

const CPP_UNTRUSTED: LspTrustNoticeLanguage = {
  id: 'cpp',
  name: 'C/C++',
  server: 'clangd',
  state: 'untrusted',
};

describe('lspTrustChipText', () => {
  it('is empty for no languages', () => {
    expect(lspTrustChipText([], 'en')).toBe('');
  });

  it('names C/C++ as it is spelled (Issues #334, #336)', () => {
    expect(lspTrustChipText([CPP_UNTRUSTED], 'en')).toBe('C/C++ features off');
  });

  it('names the language for a single untrusted language', () => {
    expect(lspTrustChipText([RUST_UNTRUSTED], 'en')).toBe('Rust features off');
    expect(lspTrustChipText([KOTLIN_UNTRUSTED], 'en')).toBe('Kotlin features off');
  });

  it('names both languages, joined, for two untrusted languages at once (Issue #245 stage 3)', () => {
    expect(lspTrustChipText([RUST_UNTRUSTED, KOTLIN_UNTRUSTED], 'en')).toBe('Rust and Kotlin features off');
    // Issue #246 stage 3: Rust and Swift share the one chip the same way.
    expect(lspTrustChipText([RUST_UNTRUSTED, SWIFT_UNTRUSTED], 'en')).toBe('Rust and Swift features off');
    // Issue #269.
    expect(lspTrustChipText([JAVA_UNTRUSTED], 'en')).toBe('Java features off');
    expect(lspTrustChipText([JAVA_UNTRUSTED, KOTLIN_UNTRUSTED], 'en')).toBe('Java and Kotlin features off');
    // Issue #335.
    expect(lspTrustChipText([CSHARP_UNTRUSTED], 'en')).toBe('C# features off');
  });
});

describe('lspTrustHeading', () => {
  it('names the language for a single untrusted language', () => {
    expect(lspTrustHeading([RUST_UNTRUSTED], 'en')).toBe('Rust features are off for this PR');
    expect(lspTrustHeading([KOTLIN_UNTRUSTED], 'en')).toBe('Kotlin features are off for this PR');
    expect(lspTrustHeading([JAVA_UNTRUSTED], 'en')).toBe('Java features are off for this PR');
    expect(lspTrustHeading([CSHARP_UNTRUSTED], 'en')).toBe('C# features are off for this PR');
    expect(lspTrustHeading([CPP_UNTRUSTED], 'en')).toBe('C/C++ features are off for this PR');
  });

  it('names both languages, joined, for two untrusted languages at once (Issue #245 stage 3)', () => {
    expect(lspTrustHeading([RUST_UNTRUSTED, KOTLIN_UNTRUSTED], 'en')).toBe('Rust and Kotlin features are off for this PR');
  });
});

describe('lspTrustDescription', () => {
  it('names the language and server, per language (Issue #245 stage 3)', () => {
    expect(lspTrustDescription(RUST_UNTRUSTED, t)).toBe(
      'Hover, peek, and Calls for Rust files need rust-analyzer, which builds and runs code from this PR: build scripts, proc macros, and any .cargo/config.toml or rust-toolchain.toml it adds.',
    );
    expect(lspTrustDescription(KOTLIN_UNTRUSTED, t)).toBe(
      'Hover, peek, and Calls for Kotlin files need kotlin-lsp, which runs code from this PR to import it: Gradle build scripts (settings.gradle.kts, build.gradle.kts) and the Gradle wrapper.',
    );
    // Issue #269 (docs/design.md §8 "Java" → "信頼", verbatim).
    expect(lspTrustDescription(JAVA_UNTRUSTED, t)).toBe(
      'Hover, peek, and Calls for Java files need jdtls, which runs code from this PR to import it: Gradle build scripts and the Gradle wrapper, or Maven build extensions and plugins (pom.xml).',
    );
    // Issue #335 (docs/design.md §8 "C#" → "信頼", verbatim).
    expect(lspTrustDescription(CSHARP_UNTRUSTED, t)).toBe(
      'Hover, peek, and Calls for C# files need the Roslyn language server, which runs code from this PR to load it: MSBuild files (.csproj, Directory.Build.props/.targets), NuGet restore, analyzers, and source generators.',
    );
    // Issue #334 (docs/design.md §8 "C++" → "信頼", verbatim).
    expect(lspTrustDescription(CPP_UNTRUSTED, t)).toBe(
      "Hover, peek, and Calls for C and C++ files need clangd, which parses this PR's sources and headers with the full clang compiler front end.",
    );
    // Issue #246 stage 3 / Issue #276 (docs/design.md §8 "Swift" → "信頼", verbatim).
    expect(lspTrustDescription(SWIFT_UNTRUSTED, t)).toBe(
      'Hover, peek, and Calls for Swift files need sourcekit-lsp, which evaluates this PR\'s Package.swift or builds its Xcode project, running its build scripts, macros, and build plugins and fetching its dependencies.',
    );
  });

  it('falls back to a generic sentence for a language this table has no entry for', () => {
    const other: LspTrustNoticeLanguage = { id: 'zig', name: 'Zig', server: 'zls', state: 'untrusted' };
    expect(lspTrustDescription(other, t)).toBe(
      'Hover, peek, and Calls for Zig files need zls, which needs to trust this PR before it runs.',
    );
  });
});

describe('lspTrustProgressVerb', () => {
  it('is Indexing for Rust and Swift and Importing for Kotlin and Java', () => {
    expect(lspTrustProgressVerb(JAVA_UNTRUSTED, t)).toBe('Importing');
    expect(lspTrustProgressVerb(CSHARP_UNTRUSTED, t)).toBe('Loading projects');
    expect(lspTrustProgressVerb(CPP_UNTRUSTED, t)).toBe('Indexing');
    expect(lspTrustProgressVerb(RUST_UNTRUSTED, t)).toBe('Indexing');
    expect(lspTrustProgressVerb(KOTLIN_UNTRUSTED, t)).toBe('Importing');
    expect(lspTrustProgressVerb(SWIFT_UNTRUSTED, t)).toBe('Indexing');
  });

  // Issue #245 stage 3 review "b5": not `'Starting'` — the popover's own
  // heading already reads `Starting ${server}` while a language isn't ready
  // (`lspTrustStatusOverride`), so reusing the same word for the body's own
  // progress line would stutter ("Starting … / Starting…").
  it('falls back to Indexing for a language this table has no entry for', () => {
    const other: LspTrustNoticeLanguage = { id: 'zig', name: 'Zig', server: 'zls', state: 'untrusted' };
    expect(lspTrustProgressVerb(other, t)).toBe('Indexing');
  });
});

describe('lspTrustAuthor', () => {
  it('is null while lsp/status has not loaded yet', () => {
    expect(lspTrustAuthor(undefined)).toBe(null);
  });

  it('is null when lsp/status omits pr_author', () => {
    expect(lspTrustAuthor(lspStatus())).toBe(null);
  });

  it('reads pr_author straight off lsp/status when present', () => {
    expect(lspTrustAuthor({ ...lspStatus(), pr_author: 'octocat' })).toBe('octocat');
  });
});
