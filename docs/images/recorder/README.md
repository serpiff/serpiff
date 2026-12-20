# README デモ動画の作り方

公開用の README（`site/README.md`。`serpiff/serpiff` の `main` に出し、画像は serpiff.com の `/img/readme/` から参照する）にある 4 本の GIF（`../viewed-{light,dark}.gif` / `../peek-{light,dark}.gif` /
`../markdown-{light,dark}.gif` / `../since-viewed-{light,dark}.gif`）と 5 本の静止画
（`../indent-{light,dark}.png` / `../storybook-{light,dark}.png` / `../questions-{light,dark}.png` /
`../suggestions-{light,dark}.png` / `../develop-{light,dark}.png`）を、実際に動く serpiff
サーバーを Playwright で操作しながら録り直すスクリプト。手で描いた・撮ったファイルはなく、
すべて `record.mjs` から生成する。

- シーン a（`viewed-*.gif`）: `internal/greet/greet.go` の 3 つの宣言を Viewed にして、
  ファイルごと畳まれるところ
- シーン b（`peek-*.gif`）: `main.go` から `Greet` → `titleCase` → `splitWords` と 3 段の
  peek を開き、それぞれ Viewed にして閉じるところ
- シーン c（`markdown-*.gif`）: `docs/usage.md` のレンダリング済み Markdown 差分にコメントを
  付けて開くところ
- シーン d（`indent-*.png`、静止画）: `ui/Card.tsx` の差分を、何も Viewed にせず・何も畳まずに
  全部映したところ。`<section>` を `<div className="frame">` で包み、`<ul>` を
  `{items.length > 0 && ( … )}` で包み、`<h2>` を `<h3>` にした差分で、インデントだけが
  変わった行（`RowKind::Whitespace`、設計書 §2「インデントだけの変更」）が、本当に
  増えた・変わった行の周りにどう薄く出るかを見せる
- シーン e（`storybook-*.png`、静止画）: 他のシーンとは別の PR（noi/serpiff-examples PR #24、
  下記参照）の `storybook/src/components/Button.stories.tsx` の差分（`Primary` の `args` 変更、
  `Small` の削除、`Disabled` の追加）と、その `▶ Stories` トグルを押して開いた下の
  パネルに base/head の Storybook をビルドして 2-up で並べたところ（設計書 §21
  「Storybook」）。ファイルは 5 つの story を持つが、パネルに映すのは `Primary`（`args` 変更）と
  `Secondary` の 2 つだけ——`Large`・`Small`（`removed`）・`Disabled`（`added`）は build-status の
  行（`Base`/`Head` の Ready 表示）と一緒にパネル自身の DOM から取り除き（`display:none`）、
  パネルの高さもその 2 つに合わせて縮める。結果として `.panel` 自身の余白（上下とも 12px 実測）が
  Primary の上と Secondary の下にそのまま同じ幅で残り、パネルの下端の線が画像の下端と一致する
- シーン f（`since-viewed-*.gif`）: PR を介さない `local_branch` セッション（下記の 3 本の
  ブランチ）で、`internal/config/load.go` の `Load` を「push で Viewed の後に変わった」状態に
  したところ（Issue #113、設計書 §6「前回 Viewed 時点との差分」）。EXAMPLES_DIR 自身の
  一時的な clone の中で、ローカルブランチを push 1（`demo/since-viewed-1`）に向けてセッションを
  作り、その状態の変更単位（`header` / `func:Load` / `func:normalize` / `func:parse`）全部に
  API で Viewed を付けてから、ブランチを push 2（`demo/since-viewed`）へ進めて `refresh` する
  ——ブラウザを開くのはその後。push 2 で実際に変わる `Load` と `header` だけが `!`/「⟲ Since last
  viewed」で戻り、push 2 で変わらない `normalize`・`parse` は Viewed のまま畳まれて残る。ここから
  先が動画になる部分: `Load` の `from viewed`（既定。前回 Viewed 時点からの差分だけ色が付く）
  ピルを押して `from base`（セッションの base との全差分。`data = normalize(data)` の行なども
  そちらで色が付く）に変え、少し止めてからもう一度押して `from viewed` へ戻す——`header` は独立した
  別の単位で自分のピルを持つため、これには触れず終始 `from viewed` のまま映る（1 つの操作に
  ピル 1 つだけ動かす方が画として分かりやすいための選択）

- シーン g（`questions-*.png`、静止画）: `internal/greet/greet.go` の `Farewell`（`return "Bye, " + titleCase(name)`、
  右側の 38 行目）に付けた質問のカード（設計書 §41「Question」）。質問は英語の
  「`Bye()` above already says goodbye. How is Farewell different, and should the two share code?」1 つで、
  回答は撮影時にローカルの `claude`（Sonnet）へ本当に聞いて得る（`POST /api/sessions/{id}/questions`）。映すのは
  差分の行の下に出るカードだけ（右パネルの Questions の区画は映さない）。切り出しはシーン d と同じく、ファイルの枠
  （見出し行から、左の枠線を含む）を入れた幅 1080px（`CONTENT_W`）で、見出し行からカードの下までのファイル全体
  （カードがファイルの末尾にあれば区画の下端まで）。左半分が空白なのは Split の本物の見た目
- シーン h（`suggestions-*.png`、静止画）: 同じファイルへの Suggestions（設計書 §24）のカード。撮影時に PR #10
  全体へ英語のプリセット（`review_en`、Sonnet）で本物の実行を走らせ（`POST .../suggestions/runs`。実行は 1 回だけで、
  やり直しはしない）、できた提案から 2 枚を選んで映す。選び方:
  - 重大度（`[must]` / `[imo]` / `[nits]`）の違う 2 つを持つファイルがあれば、そのファイルの `[must]` があればそれと、
    次に重い重大度の 1 つずつ（各重大度の最初の行）。ファイルは `[must]` のあるもの、次に `greet.go` の順
  - どのファイルにも 2 種類無ければ、警告を出して、ラベル付きの提案が 2 つ以上あるファイルのうち `greet.go` を優先
    （無ければ他のファイル）の最初の 2 枚。どこにも無ければ失敗する
  - 選ばれなかった同じファイルの提案カードは `display: none` でレイアウトから外す（その分の空きも消える。
    `isolateFile` も他のファイルを同じく `display: none` にする）ので、映るのは選んだ 2 枚だけ
  - 提案の中身は実行のたびに変わる（実測では `[must]` は `main.go` にしか付かず、`greet.go` では揃わなかった）
- シーン i（`develop-*.png`、静止画）: Develop モード（設計書 §59）の**ウィンドウ全体**（1280×800）。左のワークツリーの
  一覧と中央の Claude チャットを映し、右のレールの Changes（差分）は開かない。一覧には、クローン自身の行（`main`）と 3 本の
  ワークツリーが並ぶ: PR #10 のブランチ `readme-demo` と、`origin/main` から切っただけの `shout-tests`・`usage-docs`（一覧に
  何本も作れることを見せるため。コミットは無い）。`readme-demo` は、Review のヘッダーの `Open in Develop` から PR のセッションで
  作るとき（`#10` の入った `New worktree` のダイアログを経る）と同じ API、`POST /api/repos/{id}/develop` の `{ pr_number: 10 }`
  （§59「Develop と Review のセッションを分ける」）で作る。
  チャットは本物の会話: そのワークツリーで、ローカルの `claude`（Sonnet、エフォート `low`、モード `acceptEdits`）に
  シーン g と同じ題材（`internal/greet/greet.go` の `Farewell` が `Bye` と同じことをしていて末尾のピリオドが無い）を直すよう
  1 回だけ頼む（`POST /api/sessions/{id}/claude/start`、§65）。映るのは依頼・`Read` と `Edit` の行（閉じたまま。開くと
  一時ディレクトリの長いパスが出るため）・Claude の短い返答
- g・h・i は light と dark を **1 回の回答**から撮る（同じサーバー・セッションのままテーマだけ切り替える）ので、
  2 枚の中身は必ず同じ

## 必要なもの

1. このリポジトリのリリースビルド。

   ```sh
   cd web && npm ci && npm run build && cd ..
   cargo build --release
   ```

2. [noi/serpiff-examples](https://github.com/noi/serpiff-examples) のローカルクローン
   （`origin` が `github.com/noi/serpiff-examples` を指していること）。PR #10（head
   `readme-demo` / base `readme-demo-base`）が開いたままになっている必要がある。`ui/Card.tsx`
   の変更（シーン d が撮る対象）もこの PR に含まれている必要がある。このスクリプトはコメントの
   作成・削除しかしない — ブランチの push や作り直しなど examples リポジトリ側の変更はユーザー
   自身が行うこと。
3. 同じクローンに PR #24（head `demo/storybook` / base `demo/storybook-base`）も開いたままに
   なっている必要がある（シーン e）。`storybook/` 以下の Vite + React + Storybook 10 の
   npm プロジェクトを含む、他のシーンとは無関係な別の PR。
4. 同じクローンに、PR を介さない 3 本の**ローカル**ブランチ（シーン f）:
   `demo/since-viewed-base` / `demo/since-viewed-1` / `demo/since-viewed`（`internal/config/load.go`
   の `Load` を段階的に変えていく。上のシーン一覧参照）。`record.mjs` はこのクローンを
   さらに一時的に clone してから動かす（`cloneExamplesForSceneF`）——その clone は
   `refs/heads/*` しか引き継がないので、この 3 本は単に fetch 済みではなく**ローカルブランチ**
   として存在している必要がある（`record.mjs` 自身も `cloneExamplesForSceneF` の前に
   `git rev-parse --verify refs/heads/...` で 3 本とも確認し、無ければここを指す
   エラーで止まる）。作る・更新するコマンド:

   ```sh
   git fetch origin demo/since-viewed-base:demo/since-viewed-base demo/since-viewed-1:demo/since-viewed-1 demo/since-viewed:demo/since-viewed
   ```

   このうちどれか 1 本でも今チェックアウト中だと、その 1 本だけ「checked out」で失敗する
   （他の 2 本は更新される）——事前に別のブランチへ `checkout` してから実行すること。
5. Go 本体と `gopls` が PATH に通っていること。シーン b は `main.go` から peek を開くのに
   serpiff 内蔵の LSP 連携（gopls）を使う。
6. `gh auth login`。シーン c はスレッド一覧の取得と後始末の両方で（serpiff 自身の API 経由で）
   `gh` を使う。
7. npm が PATH に通っていること。シーン e は PR #24 の base/head それぞれで
   `npm ci && storybook build` を serpiff 自身の Storybook 連携（設計書 §21）経由で
   実行する。ビルドのたびに使い捨ての一時 worktree を作って install → build → worktree ごと
   消すので、`npm ci` は側ごと・実行のたびに必ず走る（シーン e 1 回で base/head の 2 回、
   `both` なら 4 回）——残るのは npm 自身のパッケージキャッシュだけで、実行間で共有される。
   所要時間は §21 の実測どおりキャッシュが温まっていれば数秒、冷えていれば（初回や長期間
   実行していない場合）もっとかかる。セッションは録画を行うユーザー自身の PR なので、
   serpiff 自身の GitHub 判定で自動的に信頼される想定（§8「信頼」）——ならなかった場合は
   `POST /api/sessions/{id}/lsp/trust`（ヘッダー `X-Serpiff-Trust: 1`）を直接叩く
   フォールバックが `record.mjs` 自身に入っている。
8. Node.js 18 以上。
9. シーン g・h・i だけ: `claude` CLI が PATH に通っていて、ログイン済みであること（起動する serpiff の
   Question / Suggestions / Claude チャットが `claude` を呼ぶ。設定の `[suggestions] command` を変えていなければ `claude`）。
   費用の目安は 1 回の実行あたり、シーン g が約 $0.05、シーン h が約 $0.07、シーン i が約 $0.08（どれも Sonnet。定額プランでは
   利用枠から引かれる）。light・dark を一緒に撮っても回答は 1 回ぶん。
10. シーン i だけ: EXAMPLES_DIR にローカルブランチ `main` があること（一時的な clone を `--branch main` で作るため）。

## 作り直し方

1. `cd docs/images/recorder && npm ci`
2. `npx playwright install chromium`
3. 2 の EXAMPLES_DIR を指定して実行する。

   ```sh
   EXAMPLES_DIR=/path/to/serpiff-examples node record.mjs [a|b|c|d|e|f|g|h|i|all] [light|dark|both]
   ```

   引数省略時は `all` / `both`（18 本まとめて。g・h・i は `claude` を呼ぶので費用がかかる）。出力は既定で
   `../`（`docs/images/`）直下、公開用の README が参照している名前（`{viewed,peek,markdown,since-viewed}-{light,dark}.gif` /
   `{indent,storybook,questions,suggestions,develop}-{light,dark}.png`）でそのまま書かれる。

主な環境変数:

| 変数 | 既定値 | 用途 |
| --- | --- | --- |
| `EXAMPLES_DIR` | なし（必須） | 上記クローンへのパス。`--examples-dir=<path>` でも指定可 |
| `SERPIFF_BIN` | このリポジトリの `target/release/serpiffd`（Windows は `.exe`） | 起動する serpiffd バイナリ |
| `OUT_DIR` | `docs/images/`（スクリプトの親ディレクトリ） | GIF の出力先 |
| `PORT` | `3951` | 起動するサーバーのポート（開発サーバーの 3939 は使わない） |
| `FFMPEG` | `node_modules/ffmpeg-static` | 使う ffmpeg |

## 毎回の起動で自動でやること

- 使い捨ての `SERPIFF_HOME` は毎回まっさらなので、起動のたびに使用許諾契約書とプライバシーポリシーへの同意
  （`POST /api/consent`、GET が返す版）・初回の案内の完了（`POST /api/onboarding`）・表示言語を English に固定
  （`PUT /api/settings` の `ui_language`。「自動」は OS の言語に従うため）を、その `SERPIFF_HOME` の中だけで済ませる
  （設計書 §22・§44）。実際の `SERPIFF_HOME` には触れない。
- シーン i だけはサーバーを起動トークン付き（`serve --token`、§17「起動トークン」）で起動する。Claude チャットの API は
  トークンの無い `serve` では 403 になるため。そのあいだの API の呼び出し（`api`）にはヘッダー `X-Serpiff-Token` を付け、
  ブラウザは `/?token=…` で開く。
- サーバーは自分のプロセスグループで起動する（`detached`）。端末の `Ctrl+C` がサーバーにも届くと、スクリプトが送る
  SIGINT と合わせて 2 回になり、serpiffd が後始末をせずに即座に終わる（シーン i のチャットの `claude` は別のプロセスグループに
  いるので残る）ため。`Ctrl+C` ではスクリプトが SIGINT を 1 回送り、サーバーの終了を最大 8 秒待ってから一時ディレクトリを消す。
- ウィンドウには左右にレール（各 40px、§47・§68）がある。`b` でサイドバーを閉じ、右パネルは閉じたままにして、
  差分のペイン（`CONTENT_W` = 1080px。ガターが増えて、前の 1010px では折り返す行が出たため）だけを切り出す
  ——ビューポートはその左右に 40px ずつ足した幅で、レールは映らない。フッター（§38）も映さない。
- peek を開く修飾キーは macOS では Cmd（`PEEK_KEY`）。LSP はセッションにワークツリーが割り当てられてから
  起動する（§42）ので、シーン b は定義の問い合わせが成功するまで待つ。

## GitHub への影響

- 起動する serpiff の `SERPIFF_HOME` はシーンごとに使い捨てで、`config.toml` に
  `github_viewed_sync = false` を書いてから起動する — Viewed の操作が GitHub 側の
  review に同期されることはない。
- シーン g・h は GitHub に何も書き込まない（PR のタイトル・本文・スレッドを読むだけ）。提案が GitHub の pending
  review に入るのは Accept のときだけで、スクリプトは Accept を一度も呼ばない。回答・提案は使い捨ての
  `SERPIFF_HOME` の DB にしか残らない。
- シーン i も GitHub に何も書き込まない（PR #10 を読み、head と `origin/main` を fetch するだけ。push はしない）。
  EXAMPLES_DIR 自身も変えない: 登録するのは EXAMPLES_DIR を `git clone` した一時的なクローン（`origin` は github.com に
  付け替える。シーン f と同じ）で、ワークツリー（`readme-demo`・`shout-tests`・`usage-docs`）は使い捨ての `SERPIFF_HOME` の下
  （設定の `develop_worktree_root`）に作る。ブランチとワークツリーの登録はその一時クローンの中にしか無く、`SERPIFF_HOME`・
  一時クローンとも実行のたびに（正常終了・`Ctrl+C` どちらでも）消す。
- シーン c だけは本物の pending review comment を PR #10 に作る（「コメントを付ける」操作を
  録るため）。録画の前に PR #10 に pending なスレッドが残っていないか確認し、残っていれば
  中断する。録り終えたら（録画が失敗した場合も含めて）同じセッションの DELETE API で
  docs/usage.md 上のコメントを残さず削除し、削除しきれなかった場合は終了コードを非 0 に
  して知らせる。それ以外のシーンは GitHub に何も書き込まない。
- シーン e は PR #24 のコードをローカルでビルド・実行する（`npm ci` / `storybook build`）が、
  GitHub 自体には何も書き込まない — 信頼（`lsp/trust`）もビルド出力も serpiff サーバー自身の
  ローカルな状態（使い捨ての `SERPIFF_HOME`）にしか残らない。ビルド中は examples クローン
  （EXAMPLES_DIR）自身の `.git/worktrees` にも一時的な worktree が登録されるが、ビルドが終わる
  たびに（正常終了・`Ctrl+C` どちらでも）自分で片付ける。npm 自身のパッケージキャッシュ
  （`~/.npm` 相当）には実行後も書き込まれたまま残る。
- シーン f は `local_branch` セッションで、そもそも GitHub に一切触らない
  （`crates/server/src/routes/sessions.rs` の `refresh_session` 自身のコメントのとおり）。
  作成時に渡す `base_ref` も `origin/` で始まらないローカルブランチ名
  （`SCENE_F_BASE_LOCAL_BRANCH`）にしている——`origin/` 始まりだと
  `best_effort_fetch_base`（`crates/core/src/session.rs`）が実際に GitHub へ fetch しに
  行ってしまうため（この一時クローンの `origin` は登録のために実在の github.com を指して
  いるので、素通りはしない）。EXAMPLES_DIR 自身も変更しない——読み取り専用の `git clone` で
  作った一時クローンの中だけでローカルブランチを動かし、セッション・worktree・一時クローンとも
  実行のたびに（正常終了・`Ctrl+C` どちらでも）片付ける。

## 守っている前提

- **録画中は一切スクロールしない**。各シーンは録画を始める前に自分の最大の高さを測って
  クロップ範囲を決め、以降はその範囲に収まるようにしか進めない（`verifiedClick` は対象が
  そのクロップ範囲の外にあれば、または `elementFromPoint` の結果が対象と一致しなければ、
  黙ってスクロールで辿り着こうとせず、シーン側のジオメトリのバグとして例外を投げて止まる）。
  アニメーションのシーン（a・b・c・f）は、録画の開始時に差分ペインの `scrollTop` と `window.scrollY` を控え、
  終了時（`stopCapture`）にスクロールイベントが 1 つでもあった、または位置が変わっていれば例外を投げる。
  差分のファイルの区画は、対象以外を `display: none` にして先頭に置く（`visibility: hidden` では高さが残り、
  シーン b で peek を Viewed にすると上の `greet.go`・`words.go` の区画が畳まれて高さが縮み、アプリのスクロール補正が
  最後に差分ペインを約 300px 動かしていた。アプリ側の挙動ではなく、このスクリプトの隠し方が原因）。
- **描画するカーソルと実際のクリック位置は常に同じ点**。要素を探す `find*` 系のヘルパーは
  対象に印を付けるだけで、実際にクリックする直前に `document.elementFromPoint(x, y)` で
  その印と一致するかを検証してから、描画カーソルの移動先と `page.mouse.click` に同じ
  `(x, y)` を渡す。
- Playwright の `recordVideo`（VP8 / 4:2:0 クロマサブサンプリング）は使わない — 色が
  くすみ、文字の輪郭がなまるため。代わりに CDP の `Page.startScreencast` でロスレス PNG を
  直接キャプチャし、同じバイト列が連続するフレームは間引いて（削った分の時間は直前の
  フレームの表示時間に足し込む）、ffmpeg の concat デマルチプレクサに正しい実時間を渡して
  GIF を作る。中間の動画は一度も経由しない。concat デマルチプレクサは最後のフレームの表示時間を無視するので、
  その長さ（最後の静止。`END_HOLD_MS` = 1.5 秒）は GIF の muxer の `-final_delay` で渡す。
- GIF のパレットは `palettegen stats_mode=full:max_colors=256`、書き出しは
  `paletteuse dither=none`。ディザを掛けると UI の平坦な背景にノイズが乗り、GIF の
  256 色制約と相まって文字の輪郭がぼやけるため、あえて切っている。
- シーン d・e・g・h・i は動きのない 1 枚なので、上の CDP スクリーンキャスト → ffmpeg の一連は一切通らず、
  Playwright 自身の `page.screenshot`（そのままロスレスな PNG）で直接書き出す。カーソルも
  出さない（`openSession` が仕込むオーバーレイ要素を撮る前に削除する）。
- シーン f はブラウザを開く前に、Viewed を付ける・ブランチを進める・refresh する・API の応答
  （`GET .../diff/*path` の `since_viewed`/`changed_since_viewed`/`viewed`）で状態を確かめる、
  までを**すべて済ませる**——「Viewed の後に push された」状態は実際にその順で API を呼んで
  作ったものであって、UI 操作で後から取り繕ったものではない。その後の動画部分はシーン a〜c と
  同じ CDP スクリーンキャスト → ffmpeg のパイプラインを使う——`Load` の `from viewed`/`from base`
  ピルを押すだけで、ページ自体のスクロールは一切起きない。
- シーン i は撮る前に、録る人自身の情報が写らないようにする。写っていれば撮らずに失敗する:
  - フッターの Claude のプランの使用量（§60）: チャットの `claude` が報告する録る人のアカウントの値なので、フッターの
    使用量の区画を `display: none` にする
  - フッターのレビュー依頼のチップ（§34）: 録る人の GitHub アカウントの件数なので、ブラウザで `/api/review-requests` を
    断る（件数が無いのでチップは描かれない。GitHub を読めないときと同じ）
  - 一覧のリポジトリの見出しのオーナーのアバター（`github.com/<owner>.png`）: ブラウザで `github.com` への読み込みを断る
    （オフラインのときと同じく `RepoIcon` に替わる）
  - Claude の返答の言語: `claude` は録る人の `~/.claude/settings.json` を読むので、そこに `language`（返答の言語）があると
    英語で頼んでも従わない。ワークツリーにだけ `.claude/settings.local.json`（`{"language": "english"}`。プロジェクトの
    設定はユーザーの設定より優先される）を置き、一時クローンの `info/exclude` で `git status` から外す。チャットの区画に
    日本語・中国語の文字が残っていれば失敗する
  - ほかに、行の上に残るホバーのボタンが映らないように
    ポインタを一覧の下の空いたところへ動かす。`claude` は許可待ちで止まらないよう `acceptEdits` で動かし、依頼でコマンドを
    走らせないよう頼む（許可待ちになれば失敗する）。会話の後、ワークツリーの `git diff` で `Farewell` が `Bye(` を呼ぶように
    変わったことを確かめてからページを開く
- シーン g・h はページを動かさず、差分のファイルの区画（`isolateFile` で他のファイルは隠す）を `clip` で切る。
  切る範囲は見出し行（上の余白 12px）から最後のカードの下まで。h だけは、選ばれなかった同じファイルの提案カードを
  撮る前に `display: none` にする。クリップがヘッダーバーより上、またはフッター・差分ペイン・ビューポートの下端より
  下に出るとき、カードの枚数が期待と違うときは、撮らずに失敗する。light と dark は一時ファイルに撮り、両方そろってから
  `docs/images/` へまとめて移す（片方だけ新しくなるのを防ぐ）。`claude` への質問・実行はブラウザを開く前に
  API で済ませ、答えが出てから開く。
- シーン e はページ自体は一切スクロールしない。パネル・story ペインの高さはキーボードの
  ArrowUp/ArrowDown（`role="separator"` な各リサイズハンドル自身のショートカット）で動かして
  おり、ドラッグや別の裏技は使っていない。パネルに映さない `Large`・`Small`・`Disabled` の
  story と build-status の行は、スクロールで隠すのではなく `display:none` でパネル自身の
  レイアウトから取り除く（`isolateFile` が対象外のファイルを `display: none` にするのと同じ考え方——本物の UI
  操作では届かない状態だが、実際にビルドされ描画された本物の story を、どれを画面に収めるかだけ
  script 側で選んでいる）。最後にビューポート自体の高さを、ヘッダー分＋差分の実測高さ＋
  パネルの実測高さに合わせて縮め、パネルの下端をそのまま画像の下端にしている。

キャプチャした PNG フレームとシーンごとの `SERPIFF_HOME` は OS の一時ディレクトリに
作られ、実行終了時（`Ctrl+C` で中断した場合も含む）に削除される（`docs/images/recorder/`
配下には残らない）。

`package-lock.json` はコミットする（Playwright のバージョンがダウンロードされる Chromium の
ビルドを、`ffmpeg-static` のバージョンが吐き出すバイト列を左右するため）。`node_modules/` は
コミットしない（`.gitignore`）。
