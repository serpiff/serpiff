# serpiff for Claude Code

[English](README.md) | 日本語

Claude Codeのセッションからローカルで動くコードレビューツールの[serpiff](https://github.com/serpiff/serpiff)を使えるようにする、Claude Codeのmod（関数フックのプラグイン）です。

> Claude CodeのmodのAPIはアーリーアクセスで、リリースごとに変わることがあります。

## できること

- `/serpiff [<target>]`は、ワークツリー、PR、ブランチのserpiffのReview（DevelopなどのタブがないReviewだけのページ）をブラウザで開きます。`serp session add <target> --json`でセッションを得て、`serp session url <id> --type id --review-only`でページのURLを得ます。
  - 引数がない（または空白だけ）ときは`<target>`はセッションの作業ディレクトリになり、今のワークツリーを開きます。
  - 引数があるときは前後の空白を除いて1つの値として渡します。PR（`#12`）、ブランチ名、`<base>...<head>`が使えます。
  - Developのワークツリー（serpiffのアプリが作ったもの）で引数がないときは、そのブランチの開いているPull RequestのReviewを開きます。無いときは何も開かず、そのことを出力に書きます。Pull Requestの前の変更はserpiffのアプリのDevelopにあります（引数を指定したときは、打った対象をそのまま開きます）。
  - 開く場所: Claude DesktopのCodeのセッションでは、まずブラウザのペインを試します（セッションに`preview_start`のツールがあるときに、Claude Desktopの内蔵ブラウザに新しいタブで開き、続けてペインを会話の横に出します）。ペインを出せないときは、文に`ブラウザのペインが表示されていなければ、Cmd+Shift+Bで表示できます。`（Windowsは`Ctrl+Shift+B`）を添えます。このときタブはもう開いているので、既定のブラウザには開きません。15秒たってもペインがタブを開かなければ既定のブラウザで開きます。それ以外のとき、またはペインを使えないときは、OSの既定のブラウザです（macOSは`open`、Windowsは`rundll32 url.dll,FileProtocolHandler`、LinuxとWSLは`xdg-open`）。外部のブラウザではタブを使い直すことも閉じることもできないので、実行するたびにタブが増えます。
  - URLにはserpiffの起動トークンが含まれるので、セッションには表示しません。開けなかったときも表示しません。
- コマンドは`serp`とブラウザを開くコマンドをシェルを通さずに実行するので、引数がコマンドとして解釈されることはありません。
- 出力は、`serpiffのReviewをブラウザで開きました。`（ペインなら`…ブラウザのペインで開きました。`）の1文と、`serp session add`のstderrがあれば次の行にそれ（既存のワークツリーを再利用したことなど）です。モデルには何も送りません。ほかの結果は、上のPull Requestが無いときのお知らせ、`このserpは古いため、セッションのURLを出せません。`（0.5.6より古いserp）、`serpが手元のserpiffのURLを出さなかったため、何も開きませんでした。`、`serpの出力を読み取れませんでした。`、`ブラウザを開けませんでした（<reason>）`（ブラウザを開くコマンドを起動できない、0以外で終了した、10秒たっても終わらない、またはOSが分からないとき）、そのほかの0以外の終了では`serpが終了コード<code>で終了しました`とそのstderr（stderrが空ならstdout）、`serp`を起動できないとき、または60秒（`serp session url`は30秒）たっても動いているときの`serpを実行できませんでした（<reason>）`です。serpiffが動いていなければ`serp`が起動します。
- プロンプトのフッターのモードの欄（右端の薄い文字で、`focus`などの隣）にセッションのワークツリーのレビューがどこまで進んだかを表示します。`serp session status <cwd> --json`の結果を使います（タイムアウトは10秒、`<cwd>`は毎回読み直します）。
  - `<label> · <files_viewed>/<files_total> (<viewed>/<total>) viewed`（例: `PR #42 · 12/30 (76/88) viewed`は30ファイル中12ファイル、宣言などの88単位中76単位）。すべてViewedのときも同じ形（`PR #42 · 30/30 (88/88) viewed`）で、変更がないときは`<label> · no changes`です。`<label>`はPull Requestのセッションでは`PR #<n>`、ブランチのセッションではブランチ名です。ほかのモードの後ろに（` & `でつないで）足すので、行は増えず、警告の印も付きません。ラベルと`no changes`はほかのモードと同じく薄い色で、進み具合（`12/30 (76/88) viewed`）はテーマの`suggestion`の色（青）、すべてViewedのときは`success`の色（緑）なので、ライトとダークのテーマに従います。描画するのはターミナルとデスクトップの画面だけで、フッターはテキストが変わったときだけ描き直します。
  - 更新のタイミングはセッションの開始時、30秒ごと、メインのループのターン（サブエージェントのターンは含みません）の終わり、`/serpiff`の直後です。更新は何も待たせません。セッションの開始、ターンの終わり、`/serpiff`の出力は`serp`を待ちません。
  - 同時に動く`serp session status`は1つだけです。実行中に来た要求は終わった後の1回の実行にまとめます。
  - serpiffが動いていない、ワークツリーのセッションがない、または`serp`が失敗するかタイムアウトしたときはモードを足しません。modはこのためにserpiffを起動せず（`serp session status`も起動しません）、セッションができたときにモードが出るよう、問い合わせを続けます。

- modの文（フッターの`viewed` / `no changes`、`/serpiff`の説明とその文）はserpiffの表示の言語（英語または日本語）に従います。言語は同じ`serp session status <cwd> --json`の出力の`language`から読みます（未知の値は英語）。そのため、アプリの言語の設定を変えると30秒以内（またはターンの終わり）に追いつき、言語が変わると`/serpiff`も新しい言語の説明で登録し直します。読めないとき（serpiffが動いていない、`serp`が失敗する、このフィールドのない古い`serp`）はOSの言語を使います（`defaults read -g AppleLanguages`の先頭の要素の言語の部分が`ja`（`ja-JP`など）なら日本語で、modを読み込むたびに1回だけ問い合わせます）。ラベル（`PR #<n>`またはブランチ名）、引数のヒント、`serp`自身の出力は訳しません。

## 使い方の例

- `/serpiff`は、今のワークツリーのReviewを開きます（Developのワークツリーでは、そのブランチの開いているPull RequestのReviewを開きます）。
- `/serpiff #12`は、Pull Request #12のReviewを開きます。
- `/serpiff my-branch`は、ブランチ`my-branch`のReviewを開きます。

## このmodが実行するもの・送るもの

modは自分では通信せず、何も取ってこず、外へ何も送りません。実行するコマンドと呼ぶツールは次のものだけです（コマンドは引数のリストとして渡し、シェルは通しません）。`serp`のコマンドがつながるのは、お使いのコンピューターの中のserpiff（`127.0.0.1`）だけです。

- フッターのための`serp session status <cwd> --json`。セッションの開始時、30秒ごと、メインのループのターンの終わり、`/serpiff`の直後に実行します。読むだけで、serpiffは起動しません。
- `/serpiff`を打ったときだけ、`serp session add <target> --json`（Developのワークツリーで引数がないときは、続けて`serp session add <target> --type pr --json`）と、`serp session url <id> --type id --review-only`。serpiffが動いていなければ`serp`が起動します。対象のセッションがまだなければ、serpiffがレビューのセッションを作ります（既定のようにワークツリーのパスを指すときは、そのリポジトリが未登録なら登録もします）。Pull Requestを探すときやセッションを作るときに、serpiff自身が、ご自身のアカウントでGitHubに問い合わせ、gitで取得することがあります。
- `/serpiff`を打ったときだけ、ページを開くために、Claude DesktopのCodeのセッションではそのセッションのツール`mcp__Claude_Browser__preview_start`（Claude Desktopのブラウザのペインにページを開く）と`mcp__ccd_view__show_pane`（ペインを出す）、それ以外のとき、またはペインを使えないときはOSの既定のブラウザを開くコマンド（macOSは`open`、Windowsは`rundll32 url.dll,FileProtocolHandler`、LinuxとWSLは`xdg-open`）。modはほかのツールを呼ばず、`/serpiff`を打ったとき以外にはツールを呼びません。
- `defaults read -g AppleLanguages`。macOSのコマンドで、ほかのOSでは失敗し、modの文は英語になります。serpiffの言語が`serp`からまだ分からない、または読めないときに、modを読み込むたびに多くても1回、modの文を英語と日本語のどちらにするかを決めるために実行します。

開くURLは手元のserpiffを指し、serpiffの起動トークン（serpiffを起動するたびに変わります）を含みます。渡す先はお使いのブラウザまたはブラウザのペインだけで、セッションには表示しません。OSの既定のブラウザで開いたときは、URLがブラウザの履歴に残ることがあります。serpiffのアプリ自身は（このmodではなく）、GitHub（Pull Requestを読み、レビューを投稿するときはご自身のアカウントで、新しい版を確認するときはアカウントを使わずに）、Claudeの機能を使ったときのAnthropic（ご自身のClaude Code）、言語サーバーのパッケージの配布元などと通信しますが、テレメトリはありません。serpiffの[プライバシーポリシー](https://serpiff.com/legal/privacy)をご覧ください。

## 動作を確かめた場所

ターミナル（CLI）とClaude DesktopのCodeのセッションです。VS Codeの拡張など、ほかの場所は確かめていません。

## 必要なもの

- Claude Codeのセッションの`PATH`にある`serp`。serpiffが動いていなければ起動します。
- Claude Code 2.1.346以降（modが`$.session.info`、`$.tool.list`、`$.tool.call`を使います）。
- `/serpiff`にはserp 0.5.6以降（`serp session url`が入った最初のリリース。古い`serp`ではその旨を表示します）、進み具合のモードにはserp 0.1.3以降（`serp session status`が入った最初のリリース）が必要です。古い`serp`ではモードを表示しません。
- 文言をserpiffの言語に合わせる（フッターも`/serpiff`も）には、`session status --json`が`language`を出す`serp`が必要です。古い`serp`ではOSの言語を使います。
- CLIのセッション（modは`$.process.run`で`serp`を実行しますが、これはCLIでだけ使えます）。Claude DesktopのCodeのセッションでも動きます（Claude Code 2.1.353で確かめました）。そこではブラウザのペインを使います。

## インストール

Claude Codeのターミナルのセッションで、次を実行します。

```
/plugin install serpiff --marketplace serpiff/claude-plugin
```

marketplaceを追加するか聞かれたら`y`と答え、範囲を選びます（既定はuserです）。

## 開発

チェックアウトからmodを1回だけ読み込むには次を実行します。

```sh
claude --plugin-dir <path-to-this-folder>
```

すべてのセッションで読み込むには`~/.claude/settings.json`の`env`に`CLAUDE_CODE_PLUGIN_DIRS`を設定します（Claude Desktopでもこれで読み込まれます。値は絶対パスで`~`も使えます。複数はOSのパスの区切り（macOSとLinuxでは`:`）でつなぎます）。

```json
{
  "env": {
    "CLAUDE_CODE_PLUGIN_DIRS": "<path-to-this-folder>"
  }
}
```

対話のセッションが`--plugin-dir`でmodを読み込むと、エンジンは`.claude-plugin/types/`に型定義を書き出し、modに`tsconfig.json`がないので、それを継承する`tsconfig.json`も書き出します。どちらも生成されるファイルで、このフォルダーの`.gitignore`に載っています。`-p`の実行や`claude plugin validate` / `claude plugin test`は何も書き出しません。

## 検査

```sh
claude plugin validate <path-to-this-folder>
claude plugin test <path-to-this-folder>
```

`tests/serpiff.test.ts`は`serp`をテスト用のフックに差し替えてエンジンに対して実行します。対話のセッションが`--plugin-dir`でmodを読み込んだ後（型定義が書き出されます）なら、`tsc -p <path-to-this-folder>`で型を検査することもできます。

## 問い合わせ

使い方や不具合の問い合わせはsupport@serpiff.comで受け付けますが、サポートは約束しておらず（[使用許諾契約書](https://serpiff.com/legal/eula)第10条）、答えるかどうかは提供者の判断によります。個人情報に関する請求は、プライバシーポリシーのとおりに扱います。

不具合の報告や要望は、serpiff/serpiffの[Issues](https://github.com/serpiff/serpiff/issues)にも書けます。

## ライセンス

MIT。[`LICENSE`](LICENSE)をご覧ください。
