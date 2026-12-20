# 変更履歴

serpiffのClaude Codeのmodの利用者向けの変更点を、版ごとにまとめています。書き方は[Keep a Changelog](https://keepachangelog.com/ja/1.1.0/)に従っています。

[English](CHANGELOG.md) | 日本語

## [0.1.1] - 2026-12-20

### 変更

- インストールのコマンドが`/plugin install serpiff --marketplace serpiff/claude-plugin`になりました。marketplaceをserpiff/claude-pluginに置いたので、serpiffのリリースを待たずにmodを入れて更新できます

## [0.1.0] - 2026-12-20

### 追加

- `/serpiff [<target>]`で、ワークツリー（またはPR、ブランチ）のserpiffのReview（Reviewだけのページ）をブラウザで開きます。Claude DesktopのCodeのセッションではブラウザのペインに開き（Claude Code 2.1.353で動くことを確かめました）、続けてペインを会話の横に出します。ペインを出せないときは、出し方（`Cmd+Shift+B`、Windowsは`Ctrl+Shift+B`）を表示に添えます。それ以外のとき、またはペインを使えないときはOSの既定のブラウザで開きます
- Developのワークツリーで`/serpiff`を引数なしで実行すると、そのブランチの開いているPull RequestのReviewを開きます。無いときは何も開かず、そのことを表示します
- プロンプトのフッターに、セッションのワークツリーのレビューの進み具合（例: `PR #42 · 12/30 (76/88) viewed`）を、状態に応じた色で表示します。`/serpiff`の直後にも更新します
- modの文（フッターと、`/serpiff`の説明と結果）がserpiffの表示の言語（英語または日本語）に従います。言語を読めないときはOSの言語を使います
- Claude Code 2.1.346以降が必要です。`/serpiff`にはserp 0.5.6以降も必要で、古い`serp`ではその旨を表示します

