# serpiff for Chrome

[English](README.md) | 日本語

表示しているGitHubのPull Requestをローカルで動くコードレビューツールの[serpiff](https://github.com/serpiff/serpiff)で開くChrome拡張です。

## できること

- Pull Requestのページ（`https://github.com/<owner>/<name>/pull/<n>`と、その下の`/files`や`/commits/<sha>`などのページ）ではツールバーのボタンが有効になります。押すと`serpiff://open?url=<PRのURL>`を開き、serpiffがそのPull Requestのセッションを開きます。セッションがなければ作ります（`serp session add <PR URL> --open`と同じです）。
- PRのヘッダーのCodeボタンのすぐ後ろにも、R（Review。ツールチップは`serpiffのReviewで開く`）とD（Develop。ツールチップは`serpiffのDevelopで開く`）の2つのボタンを並べて足します。どちらも`serpiff://`のURLへの普通のリンクで、Rはツールバーのボタンと同じURL、Dはそれに`&mode=develop`を付けたURLです。DはそのPull RequestのDevelopのワークツリーがあれば開き、なければNew worktreeのダイアログを開きます。ヘッダーが見つからないときは何も足しません。
- Pull Requestの一覧（`/pulls`とそのタブ（`/pulls/inbox`など）、`/<owner>/<name>/pulls`とその`/<user>`、`/<filter>/<user>`のパス。クエリのフィルターの有無は問いません）では各行のメタデータの右端に小さなRとDのボタンを足します。ここではツールバーのボタンは無効のままです（1つのPull Requestではないため）。
- ほかのすべてのページではツールバーのボタンは無効（グレー）で、何も足しません。
- serpiffに渡すURLはいつも`https://github.com/<owner>/<name>/pull/<n>`の形に正規化します（末尾のスラッシュ、サブパス、クエリ、フラグメントは付けません）。

GitHubはページを読み込み直さずに移動します。拡張はその移動にも追従します。

## 必要なもの

- serpiff 0.3.10以降。`serpiff://`のURLスキームを登録する、アプリのserpiff（`.app`）が必要です。Dのボタンには0.4.5以降が必要で、それより古い版ではReviewで開きます。serpiffが起動していなければmacOSが起動します。`serpiffd serve`と`app:dev`のビルドはこのスキームを受け取りません。
- Pull Requestのリポジトリが、あらかじめserpiffに登録されていること。

## インストール

以前にフォルダーから（「パッケージ化されていない拡張機能を読み込む」で）入れた版がある場合は、先に`chrome://extensions`でそれを削除してください。IDが違うので、両方あるとボタンが二重に出ます。古い版のserpiffのアプリにはフォルダーを読み込む手順が出ますが、その手順は要りません。

1. [Chromeウェブストアのserpiffのページ](https://chromewebstore.google.com/detail/serpiff/khijmbpipkbnfnceldibbgmdbolkchnj)を開き、「Chromeに追加」をクリックします。
2. GitHubのPull Requestを開き、ツールバーのserpiffのボタンをクリックします（パズルのピースのメニューからピン留めできます）。

拡張を入れたら、すでに開いているGitHubのタブを再読み込みしてください。更新はChromeが自動で行います。

フォルダーの版を使い続けている人のために、serpiffのアプリは起動のたびに`~/.local/share/serpiff/chrome-extension/`へ拡張を書き出します。フォルダーの版を更新するには、serpiffを更新し、`chrome://extensions`でserpiffの再読み込みボタン（↻）をクリックします。

ページ上のボタンはgithub.comから`serpiff://`を開くので、Chromeはサイトごとにserpiffを開くかを尋ねます。「常に許可」を選べます。ツールバーのボタンは拡張から開くので、Chromeの尋ね方が違う場合があります（毎回尋ねられるかもしれません）。尋ねられたら許可してください。

## 権限

- コンテンツスクリプトは`https://github.com/*`だけで動きます。ページ自身のURLを読み、ページ上のボタンを足します。
- ホストの権限、`tabs`、ネットワークへのアクセス、ストレージは使いません。
- サービスワーカーはPRのページだと知らせてきたタブのツールバーのボタンを有効または無効にし、ボタンが押されたらそのタブを`serpiff://`のURLに移動させるだけです。

## 対応していないもの

- Pull Request以外（Issue、ブランチ、比較のページ）。
- GitHub Enterprise（`github.com`以外のホスト）。

## テスト

依存はありません。Node 24以降が必要です。このフォルダー（serpiff/serpiffでは`chrome/`、ソースのリポジトリでは`integrations/chrome/`）で実行します。

```sh
node --test
```

`tests/normalize.test.mjs`は`normalize.js`のURLの正規化と、`serpiff://`のURLの組み立て（`buildOpenUrl`）を調べます。

## ライセンス

MIT。[`LICENSE`](LICENSE)をご覧ください。
