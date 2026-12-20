// Pure logic behind the header bar's "<Language> features off" trust chip
// and its popover (Issue #164 stage 2, Issue #245 stage 3, docs/design.md
// §8's "web: 信頼のチップとポップオーバー") — split out from the component
// (`components/DiffView/LspTrustNotice.tsx`) same convention as
// `lspSetupNotice.ts`, which this deliberately mirrors closely: the two
// chips are mutually exclusive (a language whose server is missing/too_old
// shows the INSTALL chip, never this one — see `headerNotices.ts`), but
// share the same shell/behavior otherwise.
//
// Issue #245 stage 3: every language-specific string this module (and its
// caller, `LspTrustNotice.tsx`) needs lives in ONE table,
// {@link LSP_TRUST_WORDING} below — Rust's wording unchanged from stage 2,
// Kotlin's per docs/design.md §8's "Kotlin" → "信頼", Swift's per §8's "Swift" (Issue #246). Everything else
// (chip/heading text, the "ready" body line, Calls' empty-state text) is
// derived from `LspTrustNoticeLanguage.name`/`server` by a plain formula
// shared across every language, not looked up per id — only the popover's
// explanatory sentence and its "in progress" verb differ enough in
// substance (what exactly the language server does with this PR's code)
// to need their own hardcoded text per language.

import type { LspState, LspStatusResponse, SetupInfo } from '../api/types';
import type { Key } from '../i18n/en';
import type { T } from '../i18n';
import { translate } from '../i18n';
import { formatList } from './list';
import { langDisplayName } from './langDisplayName';
import { CAPABILITIES, offered } from './capabilities';

/** One language the header bar's trust chip/popover should offer right now
 * — `SetupInfo.languages[id]`'s own `name`/`server` (same fields
 * `lspSetupNotice.ts`'s `LspSetupNoticeLanguage` reads off the same
 * response, rather than a second hardcoded display-name table), plus this
 * language's raw `lsp/status` state.
 *
 * `state` is almost always `'untrusted'` — the only state
 * {@link untrustedLspLanguages} actually selects on. It can be anything else
 * ONLY for a `keepActive` entry (trust was just granted for this language,
 * from `components/DiffView/LspTrustNotice.tsx`'s own `runLspTrust`): once
 * the session is trusted, `lsp/status` stops reporting `'untrusted'` at all
 * for it, but the popover/chip must keep showing (as "Starting
 * rust-analyzer…", `lib/lspTrust.ts`'s `lspTrustStatusOverride`) through to
 * `'ready'` (then fades out) or `'failed'` (then the header's own
 * `!`-tooltip on the `{}` toggle takes over instead) — see
 * `LspTrustNotice.tsx`'s own doc on why that's a component effect, not
 * something this pure function tracks.
 */
export interface LspTrustNoticeLanguage {
  id: string;
  /** `LspSetupLanguageStatus.name` — `"Rust"`. */
  name: string;
  /** `LspSetupLanguageStatus.server` — `"rust-analyzer"`. */
  server: string;
  state: LspState;
}

/** Default for `untrustedLspLanguages`'s `keepActive` parameter — see
 * `lspSetupNotice.ts`'s identically-shaped `NO_KEPT_ACTIVE_LANGUAGES` for
 * why this is named rather than an inline `new Set()` literal. */
const NO_KEPT_ACTIVE_LANGUAGES: ReadonlySet<string> = new Set();

/**
 * Which languages the header bar's trust chip/popover should offer right
 * now — every language whose `lsp/status` state is `'untrusted'` (OR is in
 * `keepActive` — see {@link LspTrustNoticeLanguage}'s own doc), AND is
 * `enabled`, AND has at least one of its own extensions among `filePaths`
 * (no point asking to trust Rust in an all-Go session), AND whose OWN
 * `setup` state ISN'T `missing`/`too_old` (review "c4": nothing to trust
 * yet if the language server itself isn't even installed — checked
 * directly against `setup` here, not derived from `missingLspLanguages`'s
 * own result, since a DISMISSED install suggestion would otherwise make
 * this function think there's nothing to exclude), provided `keptOff`
 * (this SESSION's own "Keep off" — docs/design.md §8: "このセッションでは
 * もう聞かずチップを消す", `lib/lspTrustDismissed.ts`) isn't set — unlike
 * `lspSetupNotice.ts`'s per-LANGUAGE dismissal, trust is kept off per
 * SESSION (there's only ever one PR's worth of trust to grant here), so
 * this is a plain boolean the caller has already resolved for the current
 * session, not a `ReadonlySet` of ids.
 *
 * `undefined` `setup`/`lspStatus` (still loading, or errored) reads as
 * "nothing to show" — same convention `missingLspLanguages` uses.
 *
 * Sorted by `id` for a stable order, same as `missingLspLanguages` — this
 * can report BOTH Rust and Kotlin at once now (Issue #245 stage 3: every
 * `requires_trust()` language shares this one chip/popover, worded per
 * language via {@link LSP_TRUST_WORDING}; see `LspTrustNotice.tsx`'s own doc
 * for how it lays out 2+ languages' worth of body text).
 */
export function untrustedLspLanguages(
  setup: SetupInfo | undefined,
  lspStatus: LspStatusResponse | undefined,
  filePaths: readonly string[],
  keptOff: boolean,
  keepActive: ReadonlySet<string> = NO_KEPT_ACTIVE_LANGUAGES,
): LspTrustNoticeLanguage[] {
  if (keptOff) return [];
  // Where `setup` is never read (over remote access: `setupCheck`, §96), the "c4" exclusion below is skipped and `lsp/status` alone decides,
  // so the trust row (`Turn on…`) still shows from outside. Where it is read, a `setup` still loading reads as "nothing to show".
  if (!lspStatus || (!setup && offered(CAPABILITIES.setupCheck, false))) return [];
  const result: LspTrustNoticeLanguage[] = [];
  for (const id of Object.keys(lspStatus.languages).sort()) {
    const status = lspStatus.languages[id];
    const stateQualifies = status.state === 'untrusted';
    if (!stateQualifies && !keepActive.has(id)) continue;
    if (!status.enabled) continue;
    const hasFile = filePaths.some((path) => status.extensions.some((ext) => path.endsWith(`.${ext}`)));
    if (!hasFile) continue;
    const setupStatus = setup?.languages[id];
    // Issue #164 review "c4": never offer to trust a language whose own
    // server isn't even installed yet (or is too old) — regardless of
    // whether the reader separately dismissed ITS install suggestion
    // ("Don't show", `lib/lspDismissed.ts`). Without this, dismissing the
    // install chip for a language that's both missing AND (hypothetically)
    // untrusted would fall straight through to offering "Trust this PR"
    // for a language server that doesn't exist to run — `headerNotices.ts`'s
    // own install-wins-over-trust rule only sees `missingLspLanguages`,
    // which a dismissal already empties out, so it can't catch this on its
    // own; this function has to check `setup` itself instead.
    if (setupStatus && (setupStatus.state === 'missing' || setupStatus.state === 'too_old')) continue;
    result.push({
      id,
      name: setupStatus?.name ?? langDisplayName(id),
      server: setupStatus?.server ?? id,
      state: status.state,
    });
  }
  return result;
}

/**
 * Whether the header bar's trust chip/popover could show `languageId` AT
 * ALL right now — Issue #245 stage 3 review "c1", a regression `untrustedLspMessage`'s
 * own `installMissing` input needs to reflect correctly (a plain,
 * link-less Calls message — no `Turn on…`, since there is no trust row to
 * open; Keep off is not a reason to omit it, `requestLspTrustPopover`
 * clears it):
 *
 * 1. **Issue #164 review "n2"**: `languageId`'s OWN `setup` state is
 *    `missing`/`too_old` —
 *    `untrustedLspLanguages`'s own "c4" gate already excludes it from the
 *    trust chip for this reason, REGARDLESS of whether its install
 *    suggestion was separately dismissed ("Don't show"). Passing
 *    `keptOff: false` here (not this session's own REAL Keep off state) is
 *    deliberate: Keep off is a separate concern (`Turn on…`
 *    clears it first, Issue #293) — this only asks "is there fundamentally
 *    a chip for this language to trust at all", ignoring whether the reader
 *    happens to have silenced it.
 * 2. (Issue #245 stage 3 review "m4" used to add a second reason: ANY
 *    language's install suggestion hid every trust chip, the header showing
 *    at most one LSP chip. Issue #246 stage 3 review "m1" replaced that
 *    rule — the install suggestion wins over the trust chip only for the
 *    SAME language, which reason 1 already covers, and the two chips show
 *    side by side otherwise (`headerNotices.ts`'s own doc) — so there is
 *    no second input any more.)
 */
export function couldShowLspTrustChipFor(
  setup: SetupInfo | undefined,
  lspStatus: LspStatusResponse | undefined,
  filePaths: readonly string[],
  languageId: string,
): boolean {
  return untrustedLspLanguages(setup, lspStatus, filePaths, false).some((l) => l.id === languageId);
}

/** Every language-specific string the trust chip/popover needs that ISN'T a
 * plain formula over `LspTrustNoticeLanguage.name`/`server` (Issue #245
 * stage 3) — the ONE table docs/design.md §8 asks for ("文言の表は 1 か所に
 * まとめる"). Rust's wording is unchanged from Issue #164 stage 2; Kotlin's
 * is docs/design.md §8's "Kotlin" → "信頼", verbatim; Swift's is §8's
 * "Swift" → "信頼" (Issue #246 stage 3, Issue #276); Java's is §8's "Java" → "信頼"
 * (Issue #269); C#'s is §8's "C#" → "信頼" (Issue #335); C/C++'s is §8's "C" → "文言" (Issue #336; was §8's "C++" → "信頼", Issue #334).
 *
 * `description`: the popover's explanatory sentence — names what the
 * language server actually DOES with this PR's code, which differs enough
 * in substance (Rust builds and runs build scripts/proc macros; kotlin-lsp
 * runs Gradle to import the project) that a shared template would either
 * lie for one of them or read as generic mush for both.
 *
 * `progressVerb`: the "in progress" line's own verb once Trust has been
 * pressed and this language isn't `'ready'` yet ("Indexing…" for Rust,
 * "Importing…" for Kotlin — docs/design.md §8's "Trust を押した後" resp.
 * "Kotlin" → "信頼") — everything else about that line (the heading's own
 * `Starting ${server}` / `${server} ready`, the ready body's `${name}
 * features are ready.`) is the same formula for every language, so only
 * this verb needs a table entry.
 */
interface LspTrustWording {
  description: Key;
  progressVerb: Key;
}

const LSP_TRUST_WORDING: Record<string, LspTrustWording> = {
  // `description` is the key of a literal sentence, not of a `{name}`/`{server}`
  // template (unlike `lspTrustWording`'s own fallback below) — deliberate:
  // this is Rust-specific PROSE (build scripts/proc macros/
  // `.cargo/config.toml`), not a shape every language shares, so it never
  // needed to track `setup`'s own name/server in the first place.
  rust: {
    description: 'lsp.trust.descRust',
    progressVerb: 'lsp.trust.verbIndexing',
  },
  kotlin: {
    description: 'lsp.trust.descKotlin',
    progressVerb: 'lsp.trust.verbImporting',
  },
  // Issue #246 stage 3 / Issue #276, docs/design.md §8 "Swift" → "信頼" (verbatim).
  swift: {
    description: 'lsp.trust.descSwift',
    progressVerb: 'lsp.trust.verbIndexing',
  },
  // Issue #269, docs/design.md §8 "Java" → "信頼" (verbatim).
  java: {
    description: 'lsp.trust.descJava',
    progressVerb: 'lsp.trust.verbImporting',
  },
  // Issue #335, docs/design.md §8 "C#" → "信頼" (verbatim).
  csharp: {
    description: 'lsp.trust.descCsharp',
    progressVerb: 'lsp.trust.verbLoading',
  },
  // Issue #336, docs/design.md §8 "C" → "文言" (verbatim; was §8 "C++" → "信頼", Issue #334).
  cpp: {
    description: 'lsp.trust.descCpp',
    progressVerb: 'lsp.trust.verbIndexing',
  },
};

/** Falls back to a generic sentence/verb for a `requires_trust` language
 * this table doesn't know yet, rather than throwing or showing nothing —
 * same "still SOME readable text" convention `lib/callsTree.ts`'s
 * `langDisplayName` uses for an unrecognized language id. In practice every
 * `requires_trust` language (Rust, Kotlin, Swift, Java, C#, C++) has its own entry above.
 * `progressVerb: 'Indexing'` (review "b5", not `'Starting'`): the popover
 * heading ALSO reads `Starting ${server}` while a language isn't ready yet
 * (`lspTrustStatusOverride`) — reusing the same word for the body's own
 * progress line would read as a stutter ("Starting … / Starting…"),
 * whereas Rust's own real verb ("Indexing…") is itself a reasonable
 * generic placeholder for "a language server is doing SOME kind of
 * warm-up work". */
function lspTrustWording(lang: LspTrustNoticeLanguage): LspTrustWording {
  return LSP_TRUST_WORDING[lang.id] ?? { description: 'lsp.trust.descOther', progressVerb: 'lsp.trust.verbIndexing' };
}

/** The trust row's muted description in the footer's "⚠ N" list
 * (2026-09-29, docs/design.md §7 "一覧の行の操作") — one sentence whatever
 * the languages, since trust is per PR, not per language. */
export function lspTrustRowDescription(t: T): string {
  return t('lsp.trust.rowDescription');
}

/** The header bar's chip text (docs/design.md §8: "チップ `Rust features
 * off`") — for 2+ languages needing trust at once, names all of them
 * (`lib/list.ts`'s shared `formatList`, review "b3") rather
 * than collapsing to a count, since there are at most a handful of
 * `requires_trust` languages, unlike `lspNoticeChipText`'s missing-install
 * case (which can legitimately have many). `languages` is already sorted
 * by id (`untrustedLspLanguages`'s own doc), so this reads in a stable
 * order too. */
export function lspTrustChipText(languages: readonly LspTrustNoticeLanguage[], lang: string): string {
  if (languages.length === 0) return '';
  return translate(lang, 'lsp.trust.chip', { names: formatList(languages.map((l) => l.name), lang) });
}

/** The popover's own heading line (docs/design.md §8: "見出し `Rust
 * features are off for this PR`") — same all-languages-named approach as
 * {@link lspTrustChipText} for 2+ languages. */
export function lspTrustHeading(languages: readonly LspTrustNoticeLanguage[], lang: string): string {
  if (languages.length === 0) return '';
  return translate(lang, 'lsp.trust.heading', { names: formatList(languages.map((l) => l.name), lang) });
}

/** The popover's explanatory body sentence for ONE language (docs/design.md
 * §8, verbatim per language via {@link LSP_TRUST_WORDING}) — when 2+
 * languages need trust at once, `LspTrustNotice.tsx` calls this once per
 * language and lists the sentences in sequence (docs/design.md §8: "本文は
 * 言語ごとの説明を順に"), rather than trying to merge them into one. */
export function lspTrustDescription(lang: LspTrustNoticeLanguage, t: T): string {
  return t(lspTrustWording(lang).description, { name: lang.name, server: lang.server });
}

/** The "in progress" line's verb for ONE language, once Trust has been
 * pressed and this language isn't `'ready'` yet (docs/design.md §8:
 * "Indexing…" for Rust, "Kotlin" → "信頼"'s "Importing…" for Kotlin) — see
 * {@link LSP_TRUST_WORDING}'s own doc for why only this word (not the whole
 * line) needs a per-language table entry. */
export function lspTrustProgressVerb(lang: LspTrustNoticeLanguage, t: T): string {
  return t(lspTrustWording(lang).progressVerb);
}

/** The trust popover's `Author` row (docs/design.md §8) — sourced straight
 * off `lsp/status`'s own `pr_author`, populated server-side from the SAME
 * cached auto-trust check that decided `untrusted` in the first place
 * (`crates/server/src/routes/lsp.rs`'s `TrustCacheEntry::Known`), NOT from
 * an unrelated query-cache peek at `GET .../review` (that endpoint is only
 * fetched while the Review dialog happens to be open, and — being an input
 * to a TRUST decision — this must not depend on whatever happens to be
 * sitting in a cache for a different purpose). `null` whenever the server
 * omits the field: an auto-trusted session that never asked GitHub at all,
 * or a check that failed/timed out — see `LspStatusResponse.pr_author`'s
 * own doc for the exact rule. */
export function lspTrustAuthor(lspStatus: LspStatusResponse | undefined): string | null {
  return lspStatus?.pr_author ?? null;
}
