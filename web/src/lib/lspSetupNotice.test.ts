import { describe, expect, it } from 'vitest';

import type { LspStatusResponse, SetupInfo } from '../api/types';
import {
  canInstallFromNotice,
  effectiveLspInstallState,
  installPageLink,
  installStateOnly,
  installCommandTool,
  installTarget,
  installTargetName,
  lspLanguageDescription,
  lspLanguageStatusLine,
  lspRecheckResultLine,
  lspSetupRowDescription,
  lspNoticeChipText,
  lspNoticeHeading,
  manualInstallSectionContent,
  missingLspLanguages,
  noToolDescription,
  type LspSetupNoticeLanguage,
} from './lspSetupNotice';
import { translator } from '../i18n';

const t = translator('en');

function setupInfo(overrides: Partial<SetupInfo['languages']> = {}): SetupInfo {
  return {
    ready: true,
    git: { state: 'ok', version: '2.55.0' },
    gh: { state: 'ok', version: '2.101.0', token_source: 'gh' },
    languages: {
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
      typescript: {
        state: 'ok',
        version: '7.0.2',
        command: 'tsc',
        name: 'TypeScript',
        server: 'tsc',
        install_command: 'npm i -g typescript',
        install_supported: true,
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
      go: { enabled: true, state: 'off', reason: null, extensions: ['go'] },
      typescript: {
        enabled: true,
        state: 'off',
        reason: null,
        extensions: ['ts', 'mts', 'cts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'],
      },
      ...overrides,
    },
  };
}

describe('missingLspLanguages', () => {
  it('is empty while setup or lsp/status has not loaded yet', () => {
    expect(missingLspLanguages(undefined, lspStatus(), ['a.go'], new Set())).toEqual([]);
    expect(missingLspLanguages(setupInfo(), undefined, ['a.go'], new Set())).toEqual([]);
  });

  it('is empty when every language is ok', () => {
    expect(missingLspLanguages(setupInfo(), lspStatus(), ['a.go', 'a.ts'], new Set())).toEqual([]);
  });

  it('reports a missing language whose extension is among the changed files', () => {
    const result = missingLspLanguages(
      setupInfo({ go: { state: 'missing', version: null, command: 'gopls', name: 'Go', server: 'gopls', install_command: 'go install golang.org/x/tools/gopls@latest', install_supported: true, missing_reason: null, expired: false } }),
      lspStatus(),
      ['a.go', 'b.ts'],
      new Set(),
    );
    expect(result).toEqual([
      {
        id: 'go',
        state: 'missing',
        name: 'Go',
        server: 'gopls',
        version: null,
        installCommand: 'go install golang.org/x/tools/gopls@latest',
        installSupported: true,
        missingReason: null,
      },
    ]);
  });

  it('reports typescript for a changed JavaScript file', () => {
    const result = missingLspLanguages(
      setupInfo({ typescript: { state: 'missing', version: null, command: 'tsc', name: 'TypeScript', server: 'tsc', install_command: 'npm i -g typescript', install_supported: true, missing_reason: null, expired: false } }),
      lspStatus(),
      ['a.js'],
      new Set(),
    );
    expect(result.map((r) => r.id)).toEqual(['typescript']);
  });

  it('is empty when no changed file has that language\'s extension', () => {
    const result = missingLspLanguages(
      setupInfo({ go: { state: 'missing', version: null, command: 'gopls', name: 'Go', server: 'gopls', install_command: 'go install golang.org/x/tools/gopls@latest', install_supported: true, missing_reason: null, expired: false } }),
      lspStatus(),
      ['b.ts', 'README.md'],
      new Set(),
    );
    expect(result).toEqual([]);
  });

  it('is empty when the language is missing but disabled per lsp/status', () => {
    const result = missingLspLanguages(
      setupInfo({ go: { state: 'missing', version: null, command: 'gopls', name: 'Go', server: 'gopls', install_command: 'go install golang.org/x/tools/gopls@latest', install_supported: true, missing_reason: null, expired: false } }),
      lspStatus({ go: { enabled: false, state: 'off', reason: null, extensions: ['go'] } }),
      ['a.go'],
      new Set(),
    );
    expect(result).toEqual([]);
  });

  it('excludes a dismissed language', () => {
    const result = missingLspLanguages(
      setupInfo({ go: { state: 'missing', version: null, command: 'gopls', name: 'Go', server: 'gopls', install_command: 'go install golang.org/x/tools/gopls@latest', install_supported: true, missing_reason: null, expired: false } }),
      lspStatus(),
      ['a.go'],
      new Set(['go']),
    );
    expect(result).toEqual([]);
  });

  it('reports too_old the same way as missing', () => {
    const result = missingLspLanguages(
      setupInfo({
        typescript: {
          state: 'too_old',
          version: '5.9.2',
          command: 'tsc',
          name: 'TypeScript',
          server: 'tsc',
          install_command: 'npm i -g typescript',
          install_supported: true,
          missing_reason: null,
          expired: false,
        },
      }),
      lspStatus(),
      ['a.ts'],
      new Set(),
    );
    expect(result).toEqual([
      {
        id: 'typescript',
        state: 'too_old',
        name: 'TypeScript',
        server: 'tsc',
        version: '5.9.2',
        installCommand: 'npm i -g typescript',
        installSupported: true,
        missingReason: null,
      },
    ]);
  });

  it('reports a missing language serpiff cannot install itself, like Kotlin (Swift, Issue #246)', () => {
    const result = missingLspLanguages(
      setupInfo({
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
      }),
      lspStatus({ swift: { enabled: true, state: 'off', reason: null, extensions: ['swift'] } }),
      ['Sources/App/main.swift'],
      new Set(),
    );
    expect(result.map((l) => [l.id, l.installSupported])).toEqual([['swift', false]]);
  });

  it('reports a missing Java the same way (Issue #269: no install tool, brew command to copy)', () => {
    const result = missingLspLanguages(
      setupInfo({
        java: {
          state: 'missing',
          version: null,
          command: 'jdtls',
          name: 'Java',
          server: 'jdtls',
          install_command: 'brew install jdtls',
          install_supported: false,
          missing_reason: null,
          expired: false,
        },
      }),
      lspStatus({ java: { enabled: true, state: 'off', reason: null, extensions: ['java'] } }),
      ['src/main/java/demo/App.java'],
      new Set(),
    );
    expect(result.map((l) => [l.id, l.installSupported, l.installCommand])).toEqual([
      ['java', false, 'brew install jdtls'],
    ]);
    // Not a toolchain language: the ordinary sentence, and a command to copy.
    expect(manualInstallSectionContent(result[0], false, t)).toEqual({
      heading: null,
      text: 'Hover, peek, and Calls for Java files need jdtls.',
      intro: 'Install it, then check again:',
      command: 'brew install jdtls',
      link: null,
    });
  });

  it('reports both languages, sorted by id, when both are missing', () => {
    const result = missingLspLanguages(
      setupInfo({
        go: { state: 'missing', version: null, command: 'gopls', name: 'Go', server: 'gopls', install_command: 'go install golang.org/x/tools/gopls@latest', install_supported: true, missing_reason: null, expired: false },
        typescript: { state: 'too_old', version: '5.9.2', command: 'tsc', name: 'TypeScript', server: 'tsc', install_command: 'npm i -g typescript', install_supported: true, missing_reason: null, expired: false },
      }),
      lspStatus(),
      ['a.go', 'a.ts'],
      new Set(),
    );
    expect(result.map((l) => l.id)).toEqual(['go', 'typescript']);
  });

  // -- keepActive (Issue #130 stage 2, review fix "b4") -------------------

  it('keeps an already-ok language visible as state "ok" when its id is in keepActive', () => {
    // Go is `ok` (a just-succeeded install), but its id is passed as
    // `keepActive` — it must still show, as `state: 'ok'`, for the
    // success body's fade-out to finish.
    const result = missingLspLanguages(setupInfo(), lspStatus(), ['a.go'], new Set(), new Set(['go']));
    expect(result).toEqual([
      {
        id: 'go',
        state: 'ok',
        name: 'Go',
        server: 'gopls',
        version: 'v0.23.0',
        installCommand: 'go install golang.org/x/tools/gopls@latest',
        installSupported: true,
        missingReason: null,
      },
    ]);
  });

  it('still excludes a keepActive language that has been dismissed', () => {
    const result = missingLspLanguages(setupInfo(), lspStatus(), ['a.go'], new Set(['go']), new Set(['go']));
    expect(result).toEqual([]);
  });

  it('still excludes a keepActive language with no changed file of its own', () => {
    // Issue #130 stage 2 review "b4": an install started from `SetupPanel`
    // for a language irrelevant to THIS session's diff must not make its
    // chip/section appear just because `keepActive` names it.
    const result = missingLspLanguages(setupInfo(), lspStatus(), ['b.ts'], new Set(), new Set(['go']));
    expect(result).toEqual([]);
  });

  it('still excludes a keepActive language disabled per lsp/status', () => {
    const result = missingLspLanguages(
      setupInfo(),
      lspStatus({ go: { enabled: false, state: 'off', reason: null, extensions: ['go'] } }),
      ['a.go'],
      new Set(),
      new Set(['go']),
    );
    expect(result).toEqual([]);
  });

  it('does not affect a language not named in keepActive', () => {
    // Every OTHER existing test already covers the default (`keepActive`
    // omitted) case; this pins down that passing a non-empty `keepActive`
    // for one language doesn't change the ordinary missing/too_old
    // filtering for a DIFFERENT one.
    const result = missingLspLanguages(
      setupInfo({ typescript: { state: 'missing', version: null, command: 'tsc', name: 'TypeScript', server: 'tsc', install_command: 'npm i -g typescript', install_supported: true, missing_reason: null, expired: false } }),
      lspStatus(),
      ['a.go', 'a.ts'],
      new Set(),
      new Set(['go']),
    );
    expect(result.map((l) => ({ id: l.id, state: l.state }))).toEqual([
      { id: 'go', state: 'ok' },
      { id: 'typescript', state: 'missing' },
    ]);
  });
});

const GO_MISSING: LspSetupNoticeLanguage = {
  id: 'go',
  state: 'missing',
  name: 'Go',
  server: 'gopls',
  version: null,
  installCommand: 'go install golang.org/x/tools/gopls@latest',
  installSupported: true,
  missingReason: null,
};

const TS_TOO_OLD: LspSetupNoticeLanguage = {
  id: 'typescript',
  state: 'too_old',
  name: 'TypeScript',
  server: 'tsc',
  version: '5.9.2',
  installCommand: 'npm i -g typescript',
  installSupported: true,
  missingReason: null,
};

const TS_TOO_OLD_NO_VERSION: LspSetupNoticeLanguage = { ...TS_TOO_OLD, version: null };

describe('lspNoticeChipText', () => {
  it('is empty for no languages', () => {
    expect(lspNoticeChipText([], t)).toBe('');
  });

  it('names the server for a single missing language', () => {
    expect(lspNoticeChipText([GO_MISSING], t)).toBe('gopls not installed');
  });

  it('names the version floor for a single too_old language', () => {
    expect(lspNoticeChipText([TS_TOO_OLD], t)).toBe('TypeScript 7+ required');
  });

  it('collapses to a count for two or more languages', () => {
    expect(lspNoticeChipText([GO_MISSING, TS_TOO_OLD], t)).toBe('2 language servers missing');
  });
});

describe('lspNoticeHeading', () => {
  it('names the server for a single missing language', () => {
    expect(lspNoticeHeading([GO_MISSING], t)).toBe('gopls is not installed');
  });

  it('names the version floor for a single too_old language', () => {
    expect(lspNoticeHeading([TS_TOO_OLD], t)).toBe('TypeScript 7 or later is required');
  });

  it('collapses to a count for two or more languages', () => {
    expect(lspNoticeHeading([GO_MISSING, TS_TOO_OLD], t)).toBe('2 language servers are missing');
  });
});

describe('lspLanguageDescription', () => {
  it('names the language and server for a missing language', () => {
    expect(lspLanguageDescription(GO_MISSING, t)).toBe('Hover, peek, and Calls for Go files need gopls.');
  });

  it('names the found version for a too_old language', () => {
    expect(lspLanguageDescription(TS_TOO_OLD, t)).toBe(
      'Found tsc 5.9.2. Hover, peek, and Calls for TypeScript files need TypeScript 7 or newer.',
    );
  });

  it('has no found-version sentence when too_old has no parsed version', () => {
    expect(lspLanguageDescription(TS_TOO_OLD_NO_VERSION, t)).toBe(
      'TypeScript 7 or newer could not be found. Hover, peek, and Calls for TypeScript files need it.',
    );
  });
});

const SWIFT_MISSING: LspSetupNoticeLanguage = {
  id: 'swift',
  state: 'missing',
  name: 'Swift',
  server: 'sourcekit-lsp',
  version: null,
  installCommand: 'xcode-select --install',
  installSupported: false,
  missingReason: null,
};

const SWIFT_MISSING_NOT_MACOS: LspSetupNoticeLanguage = {
  ...SWIFT_MISSING,
  installCommand: 'https://www.swift.org/install/',
};

describe('lspLanguageDescription for a toolchain language (Issue #246 stage 3)', () => {
  it('says the server comes with the toolchain, whatever the install command', () => {
    const text = 'Hover, peek, and Calls for Swift files need sourcekit-lsp, which comes with the Swift toolchain.';
    expect(lspLanguageDescription(SWIFT_MISSING, t)).toBe(text);
    expect(lspLanguageDescription(SWIFT_MISSING_NOT_MACOS, t)).toBe(text);
  });

  it('keeps the multi-language status line', () => {
    expect(lspLanguageStatusLine(SWIFT_MISSING, t)).toBe('sourcekit-lsp not installed');
  });

  it('names the server in the chip and heading', () => {
    expect(lspNoticeChipText([SWIFT_MISSING], t)).toBe('sourcekit-lsp not installed');
    expect(lspNoticeHeading([SWIFT_MISSING], t)).toBe('sourcekit-lsp is not installed');
  });
});

describe('installPageLink', () => {
  it('is the URL and a short label for an install page', () => {
    expect(installPageLink('https://www.swift.org/install/')).toEqual({
      url: 'https://www.swift.org/install/',
      label: 'swift.org/install',
    });
    expect(installPageLink('https://github.com/Kotlin/kotlin-lsp/releases')?.label).toBe(
      'github.com/Kotlin/kotlin-lsp/releases',
    );
  });

  it('is null for a command to run', () => {
    expect(installPageLink('xcode-select --install')).toBeNull();
    expect(installPageLink('go install golang.org/x/tools/gopls@latest')).toBeNull();
  });
});

describe('manualInstallSectionContent (ManualInstallLanguageSection, Issue #246 stage 3)', () => {
  it('alone with a command: the full sentence, the intro, and the command to copy', () => {
    expect(manualInstallSectionContent(SWIFT_MISSING, false, t)).toEqual({
      heading: null,
      text: 'Hover, peek, and Calls for Swift files need sourcekit-lsp, which comes with the Swift toolchain.',
      intro: 'Install it, then check again:',
      command: 'xcode-select --install',
      link: null,
    });
  });

  it('alone with an install page URL: the sentence and a link instead', () => {
    expect(manualInstallSectionContent(SWIFT_MISSING_NOT_MACOS, false, t)).toEqual({
      heading: null,
      text: 'Hover, peek, and Calls for Swift files need sourcekit-lsp, which comes with the Swift toolchain.',
      intro: null,
      command: null,
      link: { url: 'https://www.swift.org/install/', label: 'swift.org/install' },
    });
  });

  it('with other languages: a heading and the terse status line, command without the intro', () => {
    expect(manualInstallSectionContent(SWIFT_MISSING, true, t)).toEqual({
      heading: 'Swift',
      text: 'sourcekit-lsp not installed',
      intro: null,
      command: 'xcode-select --install',
      link: null,
    });
    expect(manualInstallSectionContent(SWIFT_MISSING_NOT_MACOS, true, t).link?.label).toBe('swift.org/install');
  });

  it('keeps Kotlin\'s ordinary sentence (its server is not part of a toolchain)', () => {
    const kotlin: LspSetupNoticeLanguage = {
      id: 'kotlin',
      state: 'missing',
      name: 'Kotlin',
      server: 'kotlin-lsp',
      version: null,
      installCommand: 'https://github.com/Kotlin/kotlin-lsp/releases',
      installSupported: false,
      missingReason: null,
    };
    expect(manualInstallSectionContent(kotlin, false, t)).toEqual({
      heading: null,
      text: 'Hover, peek, and Calls for Kotlin files need kotlin-lsp.',
      intro: null,
      command: null,
      link: { url: 'https://github.com/Kotlin/kotlin-lsp/releases', label: 'github.com/Kotlin/kotlin-lsp/releases' },
    });
  });
});

describe('lspSetupRowDescription', () => {
  it("is one language's popover sentence", () => {
    expect(lspSetupRowDescription([GO_MISSING], t)).toBe('Hover, peek, and Calls for Go files need gopls.');
  });

  it("lists each language's status line, one per line, for two or more", () => {
    expect(lspSetupRowDescription([GO_MISSING, TS_TOO_OLD], t)).toBe('gopls not installed\ntsc 5.9.2 found · 7+ required');
  });

  it('leaves out a language whose install already succeeded, and is empty once none is left', () => {
    const goOk: LspSetupNoticeLanguage = { ...GO_MISSING, state: 'ok' };
    expect(lspSetupRowDescription([goOk, TS_TOO_OLD], t)).toBe('tsc 5.9.2 found · 7+ required');
    expect(lspSetupRowDescription([goOk], t)).toBe('');
  });
});

describe('lspLanguageStatusLine', () => {
  it('is a plain "not installed" line for a missing language', () => {
    expect(lspLanguageStatusLine(GO_MISSING, t)).toBe('gopls not installed');
  });

  it('shows the found version and the floor for a too_old language', () => {
    expect(lspLanguageStatusLine(TS_TOO_OLD, t)).toBe('tsc 5.9.2 found · 7+ required');
  });

  it('falls back to the version floor alone when too_old has no parsed version', () => {
    expect(lspLanguageStatusLine(TS_TOO_OLD_NO_VERSION, t)).toBe('TypeScript 7+ required');
  });
});

describe('lspRecheckResultLine', () => {
  it('says "Still not found." for a missing language', () => {
    expect(lspRecheckResultLine(GO_MISSING, t)).toBe('Still not found.');
  });

  it('names the found version for a too_old language', () => {
    expect(lspRecheckResultLine(TS_TOO_OLD, t)).toBe('Still tsc 5.9.2 — 7+ required.');
  });

  it('says "too old" alone when too_old has no parsed version', () => {
    expect(lspRecheckResultLine(TS_TOO_OLD_NO_VERSION, t)).toBe('Still too old — 7+ required.');
  });

  it('is null for an ok language', () => {
    expect(lspRecheckResultLine({ ...GO_MISSING, state: 'ok' }, t)).toBeNull();
  });
});

// -- noToolDescription (review fix m3, Issue #245) ---------------------------

const KOTLIN_MISSING: LspSetupNoticeLanguage = {
  id: 'kotlin',
  state: 'missing',
  name: 'Kotlin',
  server: 'kotlin-lsp',
  version: null,
  installCommand:
    'brew install --cask kotlin-lsp && xattr -dr com.apple.quarantine "$(brew --prefix)/Caskroom/kotlin-lsp"',
  installSupported: false,
  missingReason: null,
};

describe('noToolDescription', () => {
  it('is undefined (falls back to lspLanguageDescription) while the plan has not loaded yet', () => {
    expect(noToolDescription(GO_MISSING, undefined, t)).toBeUndefined();
  });

  it('is undefined once the plan resolved with a tool found', () => {
    expect(noToolDescription(GO_MISSING, { tool: { name: 'go' } }, t)).toBeUndefined();
  });

  it('names the missing tool and where to install it once the plan confirms none was found', () => {
    expect(noToolDescription(GO_MISSING, { tool: null }, t)).toBe(
      "serpiff couldn't find `go` on PATH, so it can't install gopls for you. Install Go, then run:",
    );
  });

  it('is undefined for a language with no automated install support at all, even once the plan resolves with tool: null', () => {
    // Review fix m3: before this field existed, this case guessed a tool
    // name from `installCommand.split(' ')[0]` (`"brew"`) and showed
    // "couldn't find `brew` on PATH" regardless of whether `brew` itself
    // was actually installed — `installSupported: false` must short-circuit
    // BEFORE `plan` is even looked at.
    expect(noToolDescription(KOTLIN_MISSING, { tool: null }, t)).toBeUndefined();
  });

  it('is undefined for a language with no automated install support even while the plan is still loading', () => {
    expect(noToolDescription(KOTLIN_MISSING, undefined, t)).toBeUndefined();
  });
});

const CSHARP_MISSING: LspSetupNoticeLanguage = {
  id: 'csharp',
  state: 'missing',
  name: 'C#',
  server: 'Roslyn',
  version: null,
  installCommand: 'dotnet tool install --global roslyn-language-server --prerelease',
  installSupported: true,
  missingReason: null,
};

describe('noToolDescription for C# (Issue #335)', () => {
  it('names the missing dotnet and the SDK to install once the plan confirms none was found', () => {
    expect(noToolDescription(CSHARP_MISSING, { tool: null }, t)).toBe(
      "serpiff couldn't find `dotnet` on PATH, so it can't install Roslyn for you. Install .NET SDK 10 or later (https://dotnet.microsoft.com/download), then run:",
    );
  });
});

const PYTHON_MISSING: LspSetupNoticeLanguage = {
  id: 'python',
  state: 'missing',
  name: 'Python',
  server: 'ty',
  version: null,
  installCommand: 'uv tool install ty@latest',
  installSupported: true,
  missingReason: null,
};

describe('noToolDescription for Python (Issue #333)', () => {
  it('names the missing uv and its installation page once the plan confirms none was found', () => {
    expect(noToolDescription(PYTHON_MISSING, { tool: null }, t)).toBe(
      "serpiff couldn't find `uv` on PATH, so it can't install ty for you. Install uv (https://docs.astral.sh/uv/getting-started/installation/), then run:",
    );
  });

  it('is undefined once a tool was found', () => {
    expect(noToolDescription(PYTHON_MISSING, { tool: { name: 'uv' } }, t)).toBeUndefined();
  });
});

const PERL_MISSING: LspSetupNoticeLanguage = {
  id: 'perl',
  state: 'missing',
  name: 'Perl',
  server: 'perl-lsp',
  version: null,
  installCommand: 'cargo install --locked perl-lsp',
  installSupported: true,
  missingReason: null,
};

describe('noToolDescription for Perl (Issue #423)', () => {
  it('names the missing cargo and rustup.rs once the plan confirms none was found', () => {
    expect(noToolDescription(PERL_MISSING, { tool: null }, t)).toBe(
      "serpiff couldn't find `cargo` on PATH, so it can't install perl-lsp for you. Install Rust with cargo (https://rustup.rs), then run:",
    );
  });

  it('is undefined once a tool was found', () => {
    expect(noToolDescription(PERL_MISSING, { tool: { name: 'cargo' } }, t)).toBeUndefined();
  });
});

describe('installTargetName', () => {
  it('names go as Go', () => {
    expect(installTargetName('go', t)).toBe('Go');
  });

  it('names npm as Node.js', () => {
    expect(installTargetName('npm', t)).toBe('Node.js');
  });

  it('names rustup as itself', () => {
    expect(installTargetName('rustup', t)).toBe('rustup');
  });

  it('names dotnet as the .NET SDK, with its download page (Issue #335)', () => {
    expect(installTargetName('dotnet', t)).toBe('.NET SDK 10 or later (https://dotnet.microsoft.com/download)');
  });

  it('names uv with its installation page (Issue #333)', () => {
    expect(installTargetName('uv', t)).toBe('uv (https://docs.astral.sh/uv/getting-started/installation/)');
  });

  it('names cargo with rustup.rs (Issue #423)', () => {
    expect(installTargetName('cargo', t)).toBe('Rust with cargo (https://rustup.rs)');
  });

  it('falls back to the tool name itself for anything else', () => {
    expect(installTargetName('brew', t)).toBe('brew');
  });
});

describe('installTarget (Issue #1656)', () => {
  it('gives each install tool its name without a URL and the page that says how to install it', () => {
    expect(installTarget('go', t)).toEqual({ name: 'Go', url: 'https://go.dev/doc/install' });
    expect(installTarget('npm', t)).toEqual({ name: 'Node.js', url: 'https://nodejs.org/en/download' });
    expect(installTarget('rustup', t)).toEqual({ name: 'rustup', url: 'https://rustup.rs' });
    expect(installTarget('cargo', t)).toEqual({ name: 'Rust with cargo', url: 'https://rustup.rs' });
    expect(installTarget('dotnet', t)).toEqual({ name: '.NET SDK 10 or later', url: 'https://dotnet.microsoft.com/download' });
    expect(installTarget('uv', t)).toEqual({ name: 'uv', url: 'https://docs.astral.sh/uv/getting-started/installation/' });
  });

  it('names Japanese in Japanese and keeps the URL out of it', () => {
    const ja = translator('ja');
    expect(installTarget('dotnet', ja).name).toBe('.NET SDK 10以降');
    expect(installTarget('cargo', ja).name).toBe('cargoを含むRust');
    expect(installTargetName('uv', ja)).toBe('uv（https://docs.astral.sh/uv/getting-started/installation/）');
  });

  it('has no page for a tool it does not know', () => {
    expect(installTarget('brew', t)).toEqual({ name: 'brew', url: null });
  });
});

describe('installCommandTool', () => {
  it('is the first word of the command', () => {
    expect(installCommandTool('uv tool install ty@latest')).toBe('uv');
    expect(installCommandTool('go')).toBe('go');
  });
});

// -- C# with its server installed but no .NET 10 runtime (docs/design.md §8 "C#") ----------------

const CSHARP_NO_RUNTIME: LspSetupNoticeLanguage = {
  id: 'csharp',
  state: 'missing',
  name: 'C#',
  server: 'roslyn-language-server',
  version: null,
  installCommand: 'dotnet tool install --global roslyn-language-server --prerelease',
  installSupported: true,
  missingReason: 'dotnet_runtime',
};
const CSHARP_SERVER_MISSING: LspSetupNoticeLanguage = { ...CSHARP_NO_RUNTIME, missingReason: null };

describe('missing_reason dotnet_runtime', () => {
  it('missingLspLanguages carries the reason for a missing language, and null otherwise', () => {
    const csharp = (state: 'missing' | 'ok', missing_reason: 'dotnet_runtime' | null) =>
      setupInfo({
        csharp: { state, version: null, command: 'roslyn-language-server', name: 'C#', server: 'roslyn-language-server', install_command: CSHARP_NO_RUNTIME.installCommand, install_supported: true, missing_reason, expired: false },
      });
    const status: LspStatusResponse = lspStatus();
    status.languages.csharp = { enabled: true, extensions: ['cs'] } as LspStatusResponse['languages'][string];
    expect(missingLspLanguages(csharp('missing', 'dotnet_runtime'), status, ['A.cs'], new Set())).toEqual([CSHARP_NO_RUNTIME]);
    expect(missingLspLanguages(csharp('missing', null), status, ['A.cs'], new Set())).toEqual([CSHARP_SERVER_MISSING]);
    // A kept-active language that is already ok has no reason left.
    expect(missingLspLanguages(csharp('ok', 'dotnet_runtime'), status, ['A.cs'], new Set(), new Set(['csharp']))[0].missingReason).toBeNull();
  });

  it('says it in the chip, the heading, the description and the status line', () => {
    expect(lspNoticeChipText([CSHARP_NO_RUNTIME], t)).toBe('C# needs .NET 10');
    expect(lspNoticeHeading([CSHARP_NO_RUNTIME], t)).toBe('.NET 10 is required');
    expect(lspLanguageDescription(CSHARP_NO_RUNTIME, t)).toBe(
      'roslyn-language-server is installed, but it needs the .NET 10 runtime. Hover, peek, and Calls for C# files need it. Install .NET SDK 10 or later (https://dotnet.microsoft.com/download), then Check again.',
    );
    expect(lspLanguageStatusLine(CSHARP_NO_RUNTIME, t)).toBe('roslyn-language-server found · .NET 10 required');
    expect(lspSetupRowDescription([CSHARP_NO_RUNTIME], t)).toBe(lspLanguageDescription(CSHARP_NO_RUNTIME, t));
    expect(lspSetupRowDescription([CSHARP_NO_RUNTIME, GO_MISSING], t)).toBe(
      'roslyn-language-server found · .NET 10 required\ngopls not installed',
    );
  });

  it('keeps the count wording for two or more languages and the ordinary wording without a reason', () => {
    expect(lspNoticeChipText([CSHARP_NO_RUNTIME, GO_MISSING], t)).toBe('2 language servers missing');
    expect(lspNoticeChipText([CSHARP_SERVER_MISSING], t)).toBe('roslyn-language-server not installed');
    expect(lspLanguageDescription(CSHARP_SERVER_MISSING, t)).toBe('Hover, peek, and Calls for C# files need roslyn-language-server.');
  });

  it('says Still needs .NET 10. after a Check again', () => {
    expect(lspRecheckResultLine(CSHARP_NO_RUNTIME, t)).toBe('Still needs .NET 10.');
    expect(lspRecheckResultLine(CSHARP_SERVER_MISSING, t)).toBe('Still not found.');
  });

  it('is a manual section: no intro, no command, no link, and no install-plan wording', () => {
    expect(canInstallFromNotice(CSHARP_NO_RUNTIME)).toBe(false);
    expect(canInstallFromNotice(CSHARP_SERVER_MISSING)).toBe(true);
    expect(manualInstallSectionContent(CSHARP_NO_RUNTIME, false, t)).toEqual({
      heading: null,
      text: lspLanguageDescription(CSHARP_NO_RUNTIME, t),
      intro: null,
      command: null,
      link: null,
    });
    expect(manualInstallSectionContent(CSHARP_NO_RUNTIME, true, t)).toEqual({
      heading: 'C#',
      text: lspLanguageDescription(CSHARP_NO_RUNTIME, t),
      intro: null,
      command: null,
      link: null,
    });
    expect(noToolDescription(CSHARP_NO_RUNTIME, { tool: null }, t)).toBeUndefined();
  });
});

describe('effectiveLspInstallState', () => {
  const error = { status: 'error', exitCode: 1, outputTail: '', timedOut: false } as const;
  it('passes every state through for a language without a missingReason', () => {
    for (const state of [{ status: 'confirm' }, { status: 'running' }, error] as const) {
      expect(effectiveLspInstallState(CSHARP_SERVER_MISSING, state)).toBe(state);
    }
    expect(effectiveLspInstallState(CSHARP_SERVER_MISSING, undefined)).toBeUndefined();
  });

  it('keeps only a run in flight for a language with a missingReason', () => {
    const running = { status: 'running' } as const;
    expect(effectiveLspInstallState(CSHARP_NO_RUNTIME, running)).toBe(running);
    expect(effectiveLspInstallState(CSHARP_NO_RUNTIME, { status: 'confirm' })).toBeUndefined();
    expect(effectiveLspInstallState(CSHARP_NO_RUNTIME, error)).toBeUndefined();
    expect(effectiveLspInstallState(CSHARP_NO_RUNTIME, { status: 'success', installedVersion: null } as never)).toBeUndefined();
  });
});

describe('installStateOnly (Issue #1033)', () => {
  it('hides an update flow from the missing-server rows, and leaves an install state as it is', () => {
    const update = { command: 'x', latest: '2', note: null };
    expect(installStateOnly({ status: 'error', exitCode: 1, outputTail: '', timedOut: false, update })).toBeUndefined();
    expect(installStateOnly({ status: 'confirm', update })).toBeUndefined();
    expect(installStateOnly({ status: 'running' })).toEqual({ status: 'running' });
    expect(installStateOnly(undefined)).toBeUndefined();
  });
});
