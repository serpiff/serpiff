import { describe, expect, it } from 'vitest';

import type { LspLanguageStatus } from '../api/types';
import {
  isCPath,
  isCppPath,
  isKotlinPath,
  isPerlPath,
  isRustPath,
  isSwiftPath,
  langByExtension,
  lspLanguageForPath,
} from './langByExtension';

describe('langByExtension', () => {
  it('maps common extensions', () => {
    expect(langByExtension('main.go')).toBe('go');
    expect(langByExtension('app.tsx')).toBe('tsx');
    expect(langByExtension('index.ts')).toBe('typescript');
    expect(langByExtension('lib.rs')).toBe('rust');
    expect(langByExtension('ContentView.swift')).toBe('swift');
    expect(langByExtension('App.java')).toBe('java');
    expect(langByExtension('Program.cs')).toBe('csharp');
    expect(langByExtension('app.py')).toBe('python');
    expect(langByExtension('os/__init__.pyi')).toBe('python');
    expect(langByExtension('src/main.cpp')).toBe('cpp');
    expect(langByExtension('include/foo.h')).toBe('cpp');
    expect(langByExtension('src/main.c')).toBe('c');
    expect(langByExtension('lib/Foo/Bar.pm')).toBe('perl');
    expect(langByExtension('Cargo.toml')).toBe('toml');
    expect(langByExtension('data.json')).toBe('json');
  });

  it('maps the file names, case-sensitively, whatever directory they are in', () => {
    const table: Record<string, string> = {
      'go.mod': 'gomod',
      'go.work': 'gomod',
      Makefile: 'make',
      makefile: 'make',
      GNUmakefile: 'make',
      Dockerfile: 'docker',
      Containerfile: 'docker',
      'CMakeLists.txt': 'cmake',
      justfile: 'just',
      Justfile: 'just',
      '.justfile': 'just',
    };
    for (const [name, lang] of Object.entries(table)) {
      expect(langByExtension(name)).toBe(lang);
      expect(langByExtension(`a/b/${name}`)).toBe(lang);
    }
    expect(langByExtension('MAKEFILE')).toBeNull();
    expect(langByExtension('dockerfile')).toBeNull();
    expect(langByExtension('JUSTFILE')).toBeNull();
    expect(langByExtension('go.modx')).toBeNull();
    expect(langByExtension('xgo.mod')).toBeNull();
    expect(langByExtension('x/go.sum')).toBeNull();
    expect(langByExtension('foo.txt')).toBeNull();
    expect(langByExtension('CMakeLists.txt.bak')).toBeNull();
    expect(langByExtension('constructor')).toBeNull();
    expect(langByExtension('toString')).toBeNull();
  });

  it('maps the new extensions', () => {
    expect(langByExtension('rules.mk')).toBe('make');
    expect(langByExtension('rules.MAK')).toBe('make');
    expect(langByExtension('web.dockerfile')).toBe('docker');
    expect(langByExtension('FindFoo.cmake')).toBe('cmake');
    expect(langByExtension('tasks.just')).toBe('just');
  });

  it('maps the file-name prefixes after the extension table', () => {
    expect(langByExtension('Dockerfile.prod')).toBe('docker');
    expect(langByExtension('ci/Containerfile.dev')).toBe('docker');
    expect(langByExtension('Dockerfile.yaml')).toBe('yaml');
    expect(langByExtension('Dockerfile.dockerfile')).toBe('docker');
    expect(langByExtension('MyDockerfile.prod')).toBeNull();
    expect(langByExtension('dockerfile.prod')).toBeNull();
  });

  it('maps every Perl extension, including the uppercase .PL (the lookup lowercases)', () => {
    for (const name of ['a.pl', 'Foo.pm', 't/basic.t', 'Makefile.PL', 'Build.PL', 'app.psgi']) {
      expect(langByExtension(name)).toBe('perl');
    }
    expect(langByExtension('t')).toBeNull();
  });

  it('isPerlPath matches exactly the server-side extensions (case-sensitive)', () => {
    for (const name of ['a.pl', 'lib/Foo.pm', 't/x.t', 'Makefile.PL', 'app.psgi']) {
      expect(isPerlPath(name)).toBe(true);
    }
    for (const name of ['a.PM', 'a.pL', 'a.pod', 'a.rt', 'a.py', 'script/mojo']) {
      expect(isPerlPath(name)).toBe(false);
    }
  });

  it('maps every C++ extension', () => {
    for (const ext of ['cpp', 'cc', 'cxx', 'c++', 'hpp', 'hh', 'hxx', 'h++', 'ipp', 'inl', 'tpp', 'cppm', 'h']) {
      expect(langByExtension(`a.${ext}`)).toBe('cpp');
    }
  });

  it('maps .c to c and keeps .h as cpp', () => {
    expect(langByExtension('a.c')).toBe('c');
    expect(langByExtension('a.h')).toBe('cpp');
    // `.C` is C++ by convention: not highlighted as C.
    expect(langByExtension('a.C')).toBeNull();
  });

  it('isCppPath matches exactly the server-side extensions (case-sensitive)', () => {
    expect(isCppPath('src/a.cc')).toBe(true);
    expect(isCppPath('include/a.h')).toBe(true);
    expect(isCppPath('a.cppm')).toBe(true);
    expect(isCppPath('a.CPP')).toBe(false);
    expect(isCppPath('a.c')).toBe(false);
    expect(isCppPath('a.cs')).toBe(false);
    expect(isCppPath('a.rs')).toBe(false);
  });

  it('isCPath is `.c` only, case-sensitive (Issue #336)', () => {
    expect(isCPath('src/a.c')).toBe(true);
    expect(isCPath('a.C')).toBe(false);
    expect(isCPath('a.cc')).toBe(false);
    expect(isCPath('a.h')).toBe(false);
    expect(isCPath('a.cs')).toBe(false);
  });

  it('maps Kotlin extensions', () => {
    expect(langByExtension('Main.kt')).toBe('kotlin');
    expect(langByExtension('build.gradle.kts')).toBe('kotlin');
  });

  it('is case-insensitive', () => {
    expect(langByExtension('README.MD')).toBe('markdown');
  });

  it('uses only the final path segment', () => {
    expect(langByExtension('src/pkg/main.go')).toBe('go');
  });

  it('returns null for an unrecognized extension', () => {
    expect(langByExtension('image.png')).toBeNull();
  });

  it('returns null for a dotfile with no extension', () => {
    expect(langByExtension('.gitignore')).toBeNull();
  });

  it('returns null for a file with no extension at all', () => {
    expect(langByExtension('LICENSE')).toBeNull();
  });
});

describe('lspLanguageForPath', () => {
  // The shape `lsp/status` actually returns for both languages (docs/design.md
  // §8) — a fixture reused across this describe block.
  const languages = {
    go: { extensions: ['go'] },
    typescript: { extensions: ['ts', 'mts', 'cts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'] },
    python: { extensions: ['py', 'pyi'] },
  };

  it('matches a Go path', () => {
    expect(lspLanguageForPath('main.go', languages)).toBe('go');
    expect(lspLanguageForPath('pkg/sub/main.go', languages)).toBe('go');
  });

  it('matches Python .py and .pyi (Issue #333)', () => {
    expect(lspLanguageForPath('pkg/core.py', languages)).toBe('python');
    expect(lspLanguageForPath('stubs/os.pyi', languages)).toBe('python');
    expect(lspLanguageForPath('pkg/core.PY', languages)).toBeNull();
  });

  it('matches every TypeScript/TSX extension, including .d.ts', () => {
    for (const path of ['main.ts', 'main.mts', 'main.cts', 'lib.d.ts', 'App.tsx']) {
      expect(lspLanguageForPath(path, languages)).toBe('typescript');
    }
  });

  it('matches every JavaScript extension as typescript (one tsc serves both)', () => {
    for (const path of ['main.js', 'App.jsx', 'lib.mjs', 'conf.cjs']) {
      expect(lspLanguageForPath(path, languages)).toBe('typescript');
    }
  });

  it('returns null for a path no language in the table matches', () => {
    expect(lspLanguageForPath('README.md', languages)).toBeNull();
    expect(lspLanguageForPath('main.rb', languages)).toBeNull();
    expect(lspLanguageForPath('lib.rs', languages)).toBeNull();
  });

  // docs/design.md §8: exact-case, unlike `langByExtension` (which
  // lowercases first) — must agree with the server's own case-sensitive
  // match (`LspLanguage::matches`) so the web never thinks a request is
  // fine only for the server to 422 it.
  it('is case-sensitive, unlike langByExtension', () => {
    expect(lspLanguageForPath('main.GO', languages)).toBeNull();
    expect(lspLanguageForPath('Main.Go', languages)).toBeNull();
    expect(lspLanguageForPath('main.TS', languages)).toBeNull();
    expect(langByExtension('main.GO')).toBe('go');
  });

  it('returns null when languages is undefined (status not loaded yet)', () => {
    expect(lspLanguageForPath('main.go', undefined)).toBeNull();
  });

  it('does not itself consider whether the language is enabled — that is a separate check', () => {
    // `lspLanguageForPath` only answers "which language", not "is it
    // enabled": a language whose OWN `enabled` is `false` still matches by
    // extension here — callers combine this with `languages[id].enabled`
    // themselves (see `SplitDiff.tsx`'s `hoverAllowed`). Review fix n5
    // (2026-09-26): the fixture must actually set `enabled: false` for this
    // to assert anything — the type only needs `extensions`, but a real
    // `lsp/status` response always sends the full `LspLanguageStatus`.
    const languages: Record<string, LspLanguageStatus> = {
      go: { enabled: false, state: 'off', reason: null, extensions: ['go'] },
    };
    expect(lspLanguageForPath('main.go', languages)).toBe('go');
  });
});

describe('isRustPath', () => {
  it('is true only for a .rs path', () => {
    expect(isRustPath('lib.rs')).toBe(true);
    expect(isRustPath('crates/lang/src/rust.rs')).toBe(true);
  });

  it('is false for a Go/TypeScript/other path', () => {
    expect(isRustPath('main.go')).toBe(false);
    expect(isRustPath('main.ts')).toBe(false);
    expect(isRustPath('README.md')).toBe(false);
  });

  // Same exact-case philosophy as `lspLanguageForPath` (`crates/lang/src/rust.rs`'s
  // own module doc: "`.rs` (case-sensitive, like Go)") — must agree with
  // the server's own case-sensitive dispatch, unlike `langByExtension`,
  // which lowercases first.
  it('is case-sensitive, unlike langByExtension', () => {
    expect(isRustPath('main.RS')).toBe(false);
    expect(isRustPath('Main.Rs')).toBe(false);
    expect(langByExtension('main.RS')).toBe('rust');
  });
});

describe('isKotlinPath', () => {
  it('is true for a .kt or .kts path', () => {
    expect(isKotlinPath('Main.kt')).toBe(true);
    expect(isKotlinPath('build.gradle.kts')).toBe(true);
  });

  it('is false for a Go/Rust/other path', () => {
    expect(isKotlinPath('main.go')).toBe(false);
    expect(isKotlinPath('src/lib.rs')).toBe(false);
    expect(isKotlinPath('README.md')).toBe(false);
  });

  // Same exact-case philosophy as `isRustPath` (`crates/lang/src/kotlin.rs`'s
  // own module doc: "`.kt` and `.kts` (case-sensitive, ...)") — must agree
  // with the server's own case-sensitive dispatch, unlike `langByExtension`,
  // which lowercases first.
  it('is case-sensitive, unlike langByExtension', () => {
    expect(isKotlinPath('Main.KT')).toBe(false);
    expect(isKotlinPath('Main.Kt')).toBe(false);
    expect(langByExtension('Main.KT')).toBe('kotlin');
  });
});

describe('isSwiftPath', () => {
  it('is true only for a .swift path', () => {
    expect(isSwiftPath('main.swift')).toBe(true);
    expect(isSwiftPath('Sources/App/ContentView.swift')).toBe(true);
    expect(isSwiftPath('main.rs')).toBe(false);
    expect(isSwiftPath('main.go')).toBe(false);
    expect(isSwiftPath('swift.md')).toBe(false);
  });

  it('is case-sensitive, unlike langByExtension', () => {
    expect(isSwiftPath('main.SWIFT')).toBe(false);
    expect(isSwiftPath('Main.Swift')).toBe(false);
  });
});
