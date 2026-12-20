// The mod's own texts in the two languages serpiff shows (design.md §35 "文言の言語").
// The mod does not read anything outside this folder, so the dictionary lives here.

export type Language = 'en' | 'ja'

const messages = {
  en: {
    'footer.progress': '{filesViewed}/{filesTotal} ({viewed}/{total}) viewed',
    'footer.none': 'no changes',
    'command.description': 'Open the serpiff Review of this worktree (or a PR / branch) in the browser',
    'run.openedBrowser': 'Opened the serpiff Review in the browser.',
    'run.openedPane': 'Opened the serpiff Review in the browser pane.',
    'run.paneHint': 'If the browser pane is not shown, press {keys}.',
    'run.noPr':
      'No open pull request was found for this Develop worktree, so there is no Review to open. The changes before a pull request are in Develop in the serpiff app.',
    'run.tooOld': 'This serp is too old to print a session URL. Update serpiff to 0.5.6 or later.',
    'run.badUrl': 'serp did not print a URL to the local serpiff, so nothing was opened.',
    'run.unexpected': 'serp printed something this mod does not understand. Update serpiff.',
    'run.openFailed': 'Could not open the browser: {reason}',
    'run.exited': 'serp exited with {code}',
    'run.failed': 'Could not run serp: {reason}',
  },
  ja: {
    'footer.progress': '{filesViewed}/{filesTotal} ({viewed}/{total})がViewed',
    'footer.none': '変更なし',
    'command.description': 'このワークツリー（またはPR / ブランチ）のserpiffのReviewをブラウザで開く',
    'run.openedBrowser': 'serpiffのReviewをブラウザで開きました。',
    'run.openedPane': 'serpiffのReviewをブラウザのペインで開きました。',
    'run.paneHint': 'ブラウザのペインが表示されていなければ、{keys}で表示できます。',
    'run.noPr':
      'このDevelopのワークツリーには開いているPull Requestが見つからないため、開くReviewがありません。Pull Requestの前の変更はserpiffのアプリのDevelopにあります。',
    'run.tooOld': 'このserpは古いため、セッションのURLを出せません。serpiffを0.5.6以降に更新してください。',
    'run.badUrl': 'serpが手元のserpiffのURLを出さなかったため、何も開きませんでした。',
    'run.unexpected': 'serpの出力を読み取れませんでした。serpiffを更新してください。',
    'run.openFailed': 'ブラウザを開けませんでした（{reason}）',
    'run.exited': 'serpが終了コード{code}で終了しました',
    'run.failed': 'serpを実行できませんでした（{reason}）',
  },
} as const satisfies Record<Language, Record<string, string>>

export type MessageKey = keyof (typeof messages)['en']

export const dictionary: Record<Language, Record<MessageKey, string>> = messages

// One scan over the template: a `{name}` inside an inserted value is never looked at again,
// and a name without a value stays as written.
export const t = (
  language: Language,
  key: MessageKey,
  values: Record<string, string | number> = {},
): string =>
  dictionary[language][key].replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : whole,
  )

// `ja` is Japanese; any other value, known or not, is English.
export const fromCode = (code: string): Language => (code === 'ja' ? 'ja' : 'en')

// The first element of `defaults read -g AppleLanguages` output, e.g. `(\n    "ja-JP"\n)`.
// Like the server's `Lang::from_locale`: the part before the first `-` `_` `.` `@`, compared
// without regard to case, is `ja` for Japanese; anything else is English.
export const fromAppleLanguages = (stdout: string): Language => {
  const first = /^\s*\(\s*"?([^",\s)]+)/.exec(stdout)?.[1] ?? ''
  return first.split(/[-_.@]/)[0].toLowerCase() === 'ja' ? 'ja' : 'en'
}
