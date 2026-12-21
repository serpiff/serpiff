# 使い方

文中の「設計書 §N」は、非公開の設計書の節の番号（[development.md](development.md) の冒頭を参照）。

## インストールと初回起動

配布物は `serpiff/serpiff` の Releases にある macOS（Apple Silicon）の `.dmg` と、Windows（x64 の Windows 11）の
`.exe`（NSIS のインストーラー。下の「Windows に入れる」）。無償で一般に公開している。
macOS の入れ方は 2 つある。`gh` で入れる（次の「gh で入れる」）か、serpiff.com のダウンロードから `.dmg` を落とす
（その場合は、下の「このまま開く」の手順が要る）。開発者が自分でビルドする
ときは `make app-build`（ビルド方法は [development.md](development.md) 参照）で、出力は `target/release/bundle/dmg/serpiff_<版>_<arch>.dmg`。
アプリを使わずブラウザで開く場合は、単一バイナリの `serpiffd serve --open` でも動く（こちらのビルド方法も development.md）。

### gh で入れる

前提は次のとおり。

- Apple Silicon の Mac
- 管理者のアカウント（`/Applications` に書き込める）
- `gh`（GitHub CLI）を入れ、`gh auth login` を済ませている
- `gh` は新しいものにしておく（古いと digest が取れずに止まり、更新を案内する）

ターミナルで次の 1 行を実行する。

```
gh release download -R serpiff/serpiff -p install.sh -O - | sh
```

スクリプトは次のことをする。`sudo` は使わず、シェルの設定ファイルも書き換えない。

- 最新のリリースの `.dmg` を落とし、リリースの digest と照合する
- `/Applications/serpiff.app` に入れる（あれば置き換える）
- `~/.local/bin/serp` に、同梱の `serp` へのシンボリックリンクを置く。`~/.local/bin` が PATH に無ければ、zsh・bash・fish
  それぞれの足し方を出す（設定は自分で足す）
- 起動はしない。終わったら `open -a serpiff` で起動する

serpiff が起動していると、スクリプトは止まる。終了してから実行する。`/Applications` に書き込めない、アプリ管理で
拒まれた、などのときは、スクリプトが理由と対処を出す。

- 初回起動: `gh` で落としたファイルには隔離の印（quarantine）が付かない見込みで、「このまま開く」は要らない
  はず（まだ実機で確かめていない）。macOS に止められたら、下の手順で開く
- 更新: アプリが起動の約 10 秒後に自動で確認し、新しい版があればダイアログで知らせる（メニューの
  `serpiff ▸ Check for Updates…` からも確認できる）。同じコマンドを再実行しても更新できる
- アンインストール: `/Applications/serpiff.app` と `~/.local/bin/serp` を消す。データは残る（場所は
  下の「データの配置」の節）

### ブラウザで落とした `.dmg` の初回起動

**Apple の公証を受けていない**ので、初回起動は macOS に止められる。dmg から `serpiff.app` を Applications に
入れて開くと、「"serpiff" は開かれませんでした」（「Apple は、"serpiff" にマルウェアが含まれていないことを
検証できませんでした」）のような警告が出て開けない。次の順で開く（macOS 15 Sequoia 以降。文言は OS の版で
多少違う）。

1. いったん起動を試す（警告が出て閉じる）
2. **システム設定 → プライバシーとセキュリティ**を開き、下の方の「"serpiff" は Mac を保護するためにブロック
   されました」のような行の**「このまま開く」**を押す。このボタンは起動を試してから約 1 時間しか出ないので、
   出ていなければもう一度起動を試す
3. 確認のダイアログでもう一度**「このまま開く」**を押し、管理者のパスワードを入力する

2 回目以降は普通に起動する。app を右クリック →「開く」で抜けられるのは macOS 14 以前だけ。

### Windows に入れる

前提は次のとおり。

- x64 の Windows 11
- `git` と `gh`（GitHub CLI）を入れて PATH を通し、`gh auth login` を済ませている
- `gh` は新しいものにしておく（古いと digest が取れずに止まり、更新を案内する）

PowerShell で次の 1 行を実行する。

```
gh release download -R serpiff/serpiff -p install.ps1 -O - | Out-String | iex
```

スクリプトは次のことをする。管理者の権限は要らない。

- 最新のリリースの `serpiff_<版>_x64-setup.exe` を一時フォルダーに落とし、リリースの digest（SHA-256）と照合する
- インストーラーを起動し、終わるのを待つ。PATH の追加と上書きはインストーラーがする。終わったら一時フォルダーを消す
- 終わったら、スタートメニューから serpiff を起動する

serpiff が起動していると、スクリプトは止まる（プロセスは止めない）。終了してから実行する。

この入れ方では、実機で試したとき（v0.7.0）は SmartScreen の警告は出なかった。手で入れたいときは、Releases の `serpiff_<版>_x64-setup.exe` を落として実行する。コードの署名をしていないので、SmartScreen の
「Windows によって PC が保護されました」が出たら、**「詳細情報」を押し、出てきた「実行」を押す**。2 回目以降は
普通に起動する。

- 管理者の権限は要らない。入る場所は `%LOCALAPPDATA%\serpiff`（`C:\Users\<ユーザー>\AppData\Local\serpiff`）。
  `serpiff.exe` と `serp.exe` が並ぶ。アンインストールは「設定 → アプリ」から
- インストーラーは `%LOCALAPPDATA%\serpiff` をユーザーの PATH に足す。**開き直したターミナル**で `serp` が使える
  （すでに開いているターミナルには反映されない）。アンインストールで外す
- PATH が長すぎる（足したあとが 1000 文字を超える）か読めないときは、壊さないように足さない。このときは
  手で足す: 「システムのプロパティ → 環境変数」（スタートで「環境変数」を検索）で、ユーザーの環境変数 `Path` に
  `%LOCALAPPDATA%\serpiff` を足し、ターミナルを開き直す
- 更新はアプリが自動で確認する（メニューの Help ▸ Check for Updates… からも確認できる）。ダイアログで知らせたら
  Update Now で入れ替わる。同じコマンドを再実行しても更新できる。手で入れ直したいときは、
  新しい `serpiff_<版>_x64-setup.exe` を落として実行し直す（NSIS が前の
  インストール先を引き継ぐので、設定やデータは残る）
- 前提: `git` と `gh`（Git for Windows、GitHub CLI）が PATH にあること。セットアップスクリプト（§39）は Git for Windows の
  `sh.exe`（`git` のインストール先の `bin\sh.exe`）で動くので、スクリプトは POSIX の sh のまま書く。見つからなければ
  その旨のエラーになる
- メニューはウィンドウの上のメニューバー（File / Session / View / Help）。macOS の App メニューの項目（About、言語、
  Check for Updates…）は File と Help に入っている。ショートカットは Ctrl（Close Session は `Ctrl+W`、
  ズームは `Ctrl+0` / `Ctrl+=` / `Ctrl+-`）
- Chrome 拡張から開く `serpiff://` は、インストールで登録される

**Windows では使えない機能**（画面には出ない）:

- 常駐とログイン時の起動（ウィンドウを閉じるとアプリが終わる）
- 2 つ目のウィンドウ
- Mac をスリープさせない（keep-awake）
- アプリの更新をまたいでターミナルとチャットのプロセスを残すこと（更新でアプリが終わると止まる。チャットは再開の印で続きから始められる）
- Unity の検出（C#）と Xcode のプロジェクト（Swift）
- Orca のプラグイン
- Dock のバッジ

### 旧アプリ（sabumiru）からの移行

名前を sabumiru から serpiff に改めた。旧アプリは identifier が
違うので別のアプリとして残り、二重起動の防止も効かない。次の順で移る。

1. **旧アプリ（sabumiru）を終了してから** serpiff を起動する。動いたままだと、両方が
   同じ DB に書いてしまう
2. データ（DB、worktree、設定、ログなど）は、serpiff の初回起動時に旧いディレクトリから自動で移る
   （`SERPIFF_HOME` を指定したときは移さない）
3. serpiff でセッションが見えたら、旧アプリ（sabumiru）をアンインストールする

## `serp`（CLI）

動いている serpiff（アプリ、または `serpiffd serve`）を端末から操作する小さなクライアント。リポジトリの登録と
セッションの追加・一覧・再読み込み・削除ができ、`--open` で画面にそのセッションを出す。アプリの配布物に同梱される。

serpiff が動いていなければ、同梱の `serp` はそのアプリを起動し（`Starting serpiff...`）、立ち上がるまで最大 30 秒
待ってから続きをする。アプリの外にある `serp`（開発ビルドなど）は起動せず、終了コード 3 で終わる。
`serpiffd serve` は起動しない。`session status` も起動しない（下記）。

```
serp [-C <path>] repo add [<path>]
serp [-C <path>] repo list [--json]
serp [-C <path>] repo remove <repo> [--force]
serp [-C <path>] session add <target> [--type pr|branch] [--worktree <path>|:managed] [--open] [--json]
serp [-C <path>] session list [--repo <repo>] [--json]
serp [-C <path>] session open    <target> [--type pr|branch|id]
serp [-C <path>] session refresh <target> [--type pr|branch|id]
serp [-C <path>] session remove  <target> [--type pr|branch|id]
serp [-C <path>] session status  <target> [--type pr|branch|id] [--json]
serp [-C <path>] session url     <target> [--type pr|branch|id] [--review-only]
serp [-C <path>] worktree add <branch> [--base <ref>] [--name <name>] [--repo <repo>] [--open] [--json]
                              [--prompt-file <file|->] [--model <model>] [--mode <mode>] [--effort <effort>]
serp [-C <path>] worktree add <path> [--repo <repo>] [--open] [--json]
                              [--prompt-file <file|->] [--model <model>] [--mode <mode>] [--effort <effort>]
serp [-C <path>] worktree chat [<target>] --prompt-file <file|-> [--model <model>] [--mode <mode>] [--effort <effort>] [--repo <repo>] [--json]
serp [-C <path>] worktree list [--repo <repo>] [--json]
serp [-C <path>] worktree open   [<target>] [--repo <repo>]
serp [-C <path>] worktree remove [<target>] [--repo <repo>] [--force]
```

- `<target>` の種類は `--type` を省けば形で判定する。PR: `1` / `#1` / `<repo>#1` / PR の URL（数字だけは PR）。
  それ以外はブランチ名（`feat/x`）。`--type pr` / `--type branch` で明示でき、`--type branch` は `123` のような
  数字だけの名前をブランチとして読む。`open` / `refresh` / `remove` / `url` / `status` は `--type id` でセッションの id も指せる
- `<target>` に**ワークツリーのパス**も書ける。`/`・`.`・`~` で始まる値（`.`、`./x`、`../x`、
  `~/x`）と Windows のパス（`C:\x`、`\\server\share`）がパスで、相対パスは `-C` を適用したカレントから読む。
  `--type pr` / `--type branch` を付けてもパスはパスとして読み（作るセッションの種類だけが変わる）、`--type id` では読まない。
  そのワークツリーの HEAD のブランチ（detached HEAD は誤り）について、同じワークツリーを使うセッション
  （複数なら最後に開いたもの）を探し、無ければ同じブランチ名のブランチセッションを探す。登録されていない
  リポジトリは、元のクローンを自動で登録する（`Registered <owner/name>: <パス>` を stderr に出す）。
  `open` / `refresh` / `remove` / `url` / `status` は無ければ「見つからない」で、リポジトリも自動では登録しない（`--type` を付けても探し方は変わらない）
  - `add` は、既存のセッションが無ければ新しく作る。そのブランチに**開いた PR があれば PR のセッション**
    （ローカルと同じ名前で origin に push したブランチだけ。PR が複数あれば番号が最大のもの。その PR のセッションが
    既にあればそれを使う）、無ければブランチのセッション。ワークツリーはそのパス（Existing path）
  - `--type branch` は PR を問い合わせず、常にブランチのセッション（既存の探し方もブランチのセッションだけ）。
    `--type pr` は PR のセッションだけを探して作り、開いた PR が無ければ誤り（終了コード 1）
  - GitHub に問い合わせられないとき（オフライン、トークンが無いなど）は、stderr に
    `note: could not look up the pull request of <ブランチ名> (<理由>); creating a branch session` を出してブランチの
    セッションにする（`--type pr` は誤り）。既にあるブランチのセッションは自動では PR に切り替えない
  - PR のセッションが見るのは GitHub 上の PR の head なので、push していないローカルのコミットは出ない。
    手元の作業中まで見たいときは `--type branch`
- ブランチのセッションを serpiff で PR に切り替えると、以後は PR 番号で指す（ブランチ名では見つからず
  〔ワークツリーのパスなら PR に切り替えた後も見つかる〕、
  `session add <branch>` は同じブランチのセッションを（PR のセッションとは別に）新しく作る）
- ブランチを `<base>` と比べるときは `session add <base>...<head>`（例: `main...feat/x`）と書く。`git diff main...feat/x`
  と同じく merge-base からの差分で、GitHub の compare URL と同じ形。`<base>` は ref の名前（ブランチ、`origin/main`、タグ）。`..`（2 つ）は誤り。base は `session add` だけが
  使う。既にあるセッションが別の base と比べているときは、その旨を stderr に出して成功する（base は変えない）
- `<base>` を省いたブランチのセッションは、origin の既定ブランチ（`origin/HEAD` の指す先。例: `origin/develop`）と比べる。
  `origin/HEAD` が無ければ `origin/main`。どちらになるかは作成時に決まり、あとで `origin/HEAD` が変わっても既にある
  セッションの base は変わらない。`origin/HEAD` が無い・古いときは `git remote set-head origin --auto` で作り直せる
  （新規セッションのフォームの Base ref 欄にも、省いたときの base が出る）
- `session status` はセッションの Viewed の進み具合を出す（`PR #627  12/30 (16/23) viewed` のように
  ファイル 12/30、宣言などの単位 16/23。ブランチのセッションは `feat/x  12/30 (16/23) viewed`、すべて Viewed なら
  `30/30 (23/23) viewed`、0 なら `no changes`。`--json` は進み具合の JSON に、`serp` が使う表示の言語 `language` を足したもの）。見つからなければ
  終了コード 1、8 秒たっても serpiff が答えなければ終了コード 1。読むだけで繰り返し呼ばれることがあるため、
  **serpiff が動いていなくても起動せず**、終了コード 3 で終わる
- `<repo>` は `owner/name` か `name`（複数に当たればエラーで候補を出す）
- リポジトリは `<target>` に含めるか、カレントディレクトリから推測する（リンクされたワークツリーの中でも元のクローンに
  当たる）。別のリポジトリは `-C <path>` で指す（`git -C` と同じ）。登録されていなければ `serp repo add` を案内される
- `session add` で新しくセッションを作るときのワークツリー（既にあるセッションには効かない）:
  - 省くと、ブランチはそのブランチの既存のワークツリーがあればそれを使い（作ったあとに `Using the existing worktree of <ブランチ名>: <パス>`
    を stderr に出す）、無ければ serpiff が作る。PR は serpiff が作る。照合するのは head のブランチ名
    （`<base>...<head>` なら head）。メインのクローン自身がそのブランチを checkout していれば、クローンが使われる
  - `--worktree <path>` はそのディレクトリ（既存のワークツリー）を使う
  - `--worktree :managed` は既存のワークツリーがあっても serpiff が作る。`:` で始まる値は予約で、`:` で始まる
    ディレクトリは `./:name` と書く
- 既にあるものの `add` は成功（終了コード 0）。`--open` があれば開く
- アプリが動いているときの `--open` と `session open` は、頼んだらすぐ終わる（`Opening in serpiff…` を出して終了コード 0）。
  探す・作る・開くはアプリが続けて行い、その間アプリはヘッダーに `Opening…` を出す（要求の mode を見ているときだけ。操作は
  止まらない）。
  失敗はアプリのダイアログに出る。上に書いた stderr の行（`Registered …`、`note: …`、`Using the existing worktree …`）と
  終了コード 1 は、`--json` を付けたときだけ出る（`--json` は結果が出るまで待つ。途中で Ctrl-C で止めてもアプリは最後まで続ける）
- `repo remove` は配下にセッションが残っていれば `--force` が要る。`session remove` は確認しない
- `--json` はサーバーの API の応答をそのまま出す（`session add` は作った（既にあった）セッション、`session list` は一覧、`repo list` は repo の一覧）
- 終了コード: `0` 成功 / `1` 操作の失敗 / `2` 使い方の誤り / `3` serpiff が動いておらず、起動もできなかった（アプリの外の `serp`、30 秒以内に立ち上がらない、など）

```sh
serp repo add                           # カレントのクローンを登録
serp session add serpiff-examples#1 --open
serp session add 12 --open              # カレントのリポジトリの PR #12
serp session add feat/x --worktree :managed   # feat/x のワークツリーが既にあっても serpiff が作る
serp session add feat/x --worktree ../wt      # このディレクトリを使う
serp -C ~/dev/repo/other session add main...my-branch
serp session add . --open                # このワークツリーのセッション（無ければ作る）
serp session list --repo serpiff
serp session remove 12
serp session url 12                      # 動いている serpiff でそのセッションを web で開く URL を 1 行出す（開かない）
serp session url 12 --review-only        # Review だけの表示（`only=review`）の URL
```

`serp session url` の URL は serpiff の起動トークンを含むので、他人に渡さない。

**`serp worktree`（Develop モード）**: Develop モード（下の「Develop モード」）のワークツリーを端末から作る・一覧する・
Develop モードで開く・消す。扱うのは Develop の一覧に出るもの（`develop` のセッションと、各リポジトリの既定ブランチの行）だけで、
Review のためだけに使っているワークツリーは出ない。`serp session open` は Develop のワークツリーでも今までどおり Review で開く
（`session list` も変わらない）。仕様は設計書 §62。

- `worktree add <branch>` はそのブランチのワークツリーを作る。サーバーが画面の `Branch` と同じ規則で判定する: そのブランチをチェックアウトした
  ワークツリーがあればそれを一覧に加え（`worktree add <path>` と同じ。出力も `Added worktree …` / `Already exists: …`）、
  手元のブランチか `origin/` のブランチだけがあればそれからワークツリーを作り（`--base` は使わない）、どれでもなければ新しいブランチで作る
  （fetch していないリモートのブランチは新しいブランチになる）。リポジトリは `--repo`、無ければカレントのリポジトリ。
  ディレクトリの名前（`--name`）の既定は画面と同じで、ブランチの `[A-Za-z0-9._-]` の外の文字（`/` を含む）の並びを 1 つの `-` にしたもの
  （`noi/fix-login` → `noi-fix-login`）。新しいブランチで `--base` を省くと `origin/<既定ブランチ>` から切る。取り込み以外の作成は fetch するので数秒かかり、
  その間 stderr に `Creating the worktree…` を出す。既存のブランチでは `--base` は使われず、ワークツリーを取り込むときは `--name` も使われない
  （どちらも stderr に `注：…` の 1 行を出す。`--json` では出さない）。作ったときは `Created worktree <名前> (<ブランチ>): <パス>` を出す
- `worktree add <path>`（`/`・`.`・`~` で始まる値、Windows のパス）は、作ってあるワークツリーを一覧に加える。
  既にあれば成功（終了コード 0）で `Already exists: …` を出す。`--base` と `--name` は使えない（終了コード 2）。
  リポジトリが登録されていなければ、先にそのクローンで `serp repo add`。リポジトリそのもの（クローン）のパスなら、画面の既定ブランチの行と同じにセッションを作る
- `--open` は、作った（加えた）ワークツリーを Develop モードで開く
- `--prompt-file <file>` は、作った（加えた）ワークツリーで Claude チャットの新しい会話を始め、ファイルの中身を最初の発言として送る
  （`-` は標準入力。`worktree add <path>` でも使える）。成功すると作成の行に続けて
  `Started Claude (<モデル>, <モード>): <Claude のセッション id>` を出す（待つ間、stderr に `Starting Claude…`）。
  `--model`（既定 `opus`。`fable` / `opus` / `sonnet` / `haiku` や、モデルの名前）と `--mode`（既定 `auto`。
  `default` / `acceptEdits` / `plan` / `auto` / `dontAsk` / `bypassPermissions`）と `--effort`（既定 `medium`。
  `low` / `medium` / `high` / `xhigh` / `max`。対応しないモデルでは無視される）は `--prompt-file` と一緒のときだけ使え、
  単独なら終了コード 2。ファイルを読めない・空・256 KiB を超えるときは、serpiff に繋ぐ前（ワークツリーを作る前）に終了コード 1。
  `-` で標準入力が端末なら、stderr に `Ctrl-D` で終える旨を出す。
  起動トークンの無い `serpiffd serve` では使えない（`--token` を付けて起動する）。
  `--json` は作成の応答に `claude: { session_id, model, permission_mode }` を足したもの（server の知らせがあれば `claude.notes`。文字列の配列で、空なら無い）
- 会話を始められなかったとき（始まる前に Claude が終了した `claude_exited`、既に動いている `running`、30 秒以内に応答がない
  `claude_timeout`、など）は理由を書いて終了コード 1。作ったワークツリーは残り、`serp worktree chat <名前> --prompt-file <file>`
  でやり直せると案内する。ただし、会話が動いているか、動いているかもしれないときは案内しない:
  `claude_timeout`（まだ始まっている途中かもしれない。serpiff のチャットで確かめる）、`running`（既に動いている）、
  `replaced`（始めている間に止められたか、別の会話に置き換わった）、`session_gone`（セッションが削除された）。
  `--open` を付けて開くのが済んでいれば、この失敗はアプリのダイアログには出さない（開けなかったわけではないため）。
  `--json` では、作成の応答に `claude_error: { code, message }` を足して出し、終了コード 1
- `worktree chat [<target>]` は、Develop のワークツリーで会話を始める。`<target>` の探し方は `open` / `remove` と同じ
  （下）。既定ブランチの行でセッションがまだ無ければ、`open` と同じく先にそのセッションを作る。そのワークツリーで Claude が
  既に動いていれば断る（止めるのは画面の Stop）。`--json` は `{ session_id: <serpiff のセッション id>, claude: { session_id, model, permission_mode } }`（server の知らせがあれば `claude.notes`。文字列の配列で、空なら無い。人向けの出力では notes を stderr に 1 文 1 行で出す）。bot の `claude` が走らせたときは環境変数 `SERPIFF_BOT_ID` を読んで server に伝え、worker が止まると bot が起こされる。読めない値（数でない・大きすぎる）のときは stderr に `注：SERPIFF_BOT_ID=<値>はbotのidとして読めないので、この会話が止まっても誰にも知らせません` の 1 行を出して続ける（`--json` でも出る）
- `--open --json` は、JSON（作成の応答）だけを出し、開く依頼は送るが結果を待たない
- `worktree list` は表 `ID  REPO  NAME  BRANCH  CLAUDE  PATH`。並びは画面と同じ（リポジトリ名 → 既定ブランチの行 → 名前）。
  まだセッションの無い既定ブランチの行の `ID` は `-`。`CLAUDE` は許可待ちが `permission`、応答中が `busy`（ほかは空）。バックグラウンドのタスク（サブエージェントなど）がある間も `busy`。
  `--json` は `serp session list --json` のうち Develop のもの（セッションの無い既定ブランチの行は出ない）
- `worktree open` と `worktree remove` の `<target>` は、ワークツリーの名前（一覧の `NAME`。ディレクトリ名）、無ければブランチ名、
  またはパス。省くと、カレントのワークツリーを指す（ワークツリーの中のディレクトリでも）。複数のリポジトリに同じ名前があれば、
  `--repo`、無ければカレントのリポジトリで絞り、それでも 1 つにならなければ候補を出して終了コード 1。
  リポジトリそのもの（クローン）の行は、クローンのディレクトリ名、チェックアウトしているブランチ、クローンの中での引数なし、のどれでも指せる。
  Develop の一覧に無いワークツリー（Review のセッションしか無い、未登録）は、`serp worktree add <path>` を案内して終了コード 1
- `worktree open` は Develop モードで開く。アプリは `Opening in serpiff (Develop)…` を出して終了コード 0（`serpiffd serve` はブラウザで開く）。
  既定ブランチの行でセッションがまだ無ければ、先にそのセッションを作る。Develop モードで開くのはこのコマンドだけで、
  Orca・Chrome 拡張の R とツールバーのボタン・`serp session …` は Review で開く
- `worktree remove` は確認しない（git の remove が、`--force` なしでは失うものを断る）。ワークツリーとブランチ（push 済みのときだけ）を消す。
  未コミットの変更、どのブランチにも入っていない detached HEAD のコミット、git が断った場合は、理由を書いて終了コード 1 で終わり、
  `--force` で続けられる。`git worktree lock` されたものは `--force` でも消えず、`git worktree unlock <パス>` を案内する。
  既定ブランチの行（クローンそのもの）は消せない（クローンが無くなっているときは、そのセッションを消せる）。`worktree add <path>` で加えたものは、
  セッションだけが消え、フォルダとブランチは残る（stderr に書く）
- 失敗は終了コード 1。`worktree add --open` と `worktree open` の失敗は、ほかの `--open` と同じくアプリのダイアログにも出る（§32）

```sh
serp worktree add noi/fix-login           # ~/serpiff/workspaces/<リポジトリ>/noi-fix-login に作る
serp worktree add noi/fix-login --base origin/develop --open
serp worktree add noi/fix-login --prompt-file task.md --model sonnet   # 作って、task.md を渡して Claude を始める
serp worktree add ../wt/feature-x         # 作ってあるワークツリーを一覧に加える
serp worktree chat noi-fix-login --prompt-file task.md
serp worktree list --repo serpiff
serp worktree open noi-fix-login          # 名前（ブランチ名 noi/fix-login でもよい）
serp worktree open                        # カレントのワークツリー
serp worktree remove noi-fix-login --force
```

**シェル補完**: `serp completion <shell>`（`bash` / `zsh` / `fish` / `powershell` / `elvish`）が、Tab 補完を読み込む
スクリプトを出す。サブコマンド・フラグ・`--type` の値に加えて、`<repo>`（登録済みのリポジトリ）と `<target>`
（`session open` などはカレントのリポジトリのセッション、`session add` はそのクローンのローカルブランチ、`worktree open` / `chat` / `remove` は Develop のワークツリーの名前）も補完する。`worktree add --base` は `origin/*`、`--model` は `fable` / `opus` / `sonnet` / `haiku`、`--mode` は 6 つの値（上）、`--effort` は 5 つの値（上）を補完する。
Tab のたびに `serp` 自身が候補を返すので、`serp` を更新してもスクリプトは古くならない。serpiff が動いていなければ
セッションとリポジトリの候補は出ない（補完では起動しない）。`session add` のブランチは git から出すので、動いていなくても出る（`--type pr` のときは出ない）。

- bash: `~/.bashrc` に `eval "$(serp completion bash)"`
- zsh: `~/.zshrc` の `compinit` より後に `eval "$(serp completion zsh)"`
- fish: `serp completion fish > ~/.config/fish/completions/serp.fish`
- PowerShell: `$PROFILE` に `serp completion powershell | Out-String | Invoke-Expression`
- Elvish: `~/.config/elvish/rc.elv` に `eval (serp completion elvish | slurp)`

**PATH への導入**: macOS のインストーラーは PATH を変えない（Windows は上の「Windows に入れる」のとおり、インストーラーが足す）。

- macOS: `~/.local/bin` にシンボリックリンクを置く（sudo が要らない）:
  `mkdir -p ~/.local/bin && ln -sf /Applications/serpiff.app/Contents/MacOS/serp ~/.local/bin/serp`。
  `~/.local/bin` は macOS の既定の PATH に無いので、ログインシェルの設定で PATH に足す（zsh は `~/.zprofile` に
  `export PATH="$HOME/.local/bin:$PATH"`、fish は `fish_add_path ~/.local/bin`）。Orca などログインシェルの PATH を
  取り込むアプリからも、これで呼べる

### Orca から開く

Orca のワークツリーを serpiff で開ける。Orca の設定のワークツリーの
「アプリで開く」にカスタムアプリを足す:

- ラベル: `serpiff`
- コマンド: `serp session add --open`（Orca がワークツリーのルートを最後の引数に付ける）
- ブランチに開いた PR があれば PR のセッションで開く。GitHub に問い合わせられないとき（トークン切れなど）はブランチの
  セッション（Orca では理由の note は見えない）

前提として、上の「PATH への導入」で `serp` を PATH に通しておく（macOS は `~/.local/bin/serp` のリンク）。
serpiff が動いていなければ起動する。Orca は `serp` の出力を捨てるので、開けなかったとき（detached HEAD など）は
serpiff のウィンドウにダイアログで理由が出る（アプリのとき。`serpiffd serve` では出ない）。

### Orca のプラグイン

Orca のプラグインで、フォーカス中のワークスペースを serpiff の Review として、Orca のブラウザのタブに開ける
（Orca を離れずに、ターミナルの横で差分を読む）。上の「アプリで開く」とは別の入口で、アプリのウィンドウは開かない（動いているアプリの表示は変えない。serpiff が動いていなければ `serp` がウィンドウを出さずに起動する。Dock のアイコンは出る）。
serpiff 0.5.6 以降が前提。Orca には最初はコミュニティカタログが入っていないので、一度だけ足してから入れる。
Orca の画面では、設定の Plugins → Add marketplace で URL `https://github.com/stablyai/orca-community-plugins.git`、
Ref `main` を足し、`serpiff` を検索して Install する（ページ: <https://orca.dev/plugins/serpiff/orca-plugin>。ページの
「Open in Orca」は `orca://plugins/serpiff.serpiff?catalog=community`）。ターミナルでは次のとおり（カタログの追加も、コードを動かす
プラグインの入れ方も、`--approve` なしでは `approval_required`（終了コード 3）で止まり、その URL とブランチの fingerprint を `--approve <fingerprint>` に付けて実行し直すまで足されない・入らない）:

```sh
orca plugin catalog add stablyai/orca-community-plugins
orca plugin install serpiff.serpiff
```

カタログを使わずに、リポジトリから直接入れることもできる:

```sh
orca plugin install serpiff/orca-plugin
```

（開発するときは、チェックアウトから `orca plugin dev load <リポジトリ>/integrations/orca` でも読み込める。）

Orca がプラグインに与える権限（`trusted-worker`、`storage:own`、`settings:own`）を出して承認を求める。承認は
自分で行う（内容は <https://github.com/serpiff/orca-plugin> の README）。

- 狭い幅（右に分割したときなど）でも、行の `+` と行番号の選択はデスクトップと同じ（マウスで使うため）
- 使い方: コマンドパレットの `serpiff: Review this workspace`、またはステータスバーの `serpiff`。Orca が
  表示しているワークスペースを開く。タブは Review だけ（Develop には切り替わらない）
- 開くもの: 開いた PR があれば PR のセッション。例外として、PR を作る前に開いてブランチのセッションができたワークスペースは、
  PR ができてもブランチのセッションのまま（§32）。Develop のワークツリーは PR ができれば PR を開く。PR が無く Develop の
  ブランチでもなければブランチのセッション
- Develop のワークツリーで開いた PR が見つからないとき: 開かずに、macOS のダイアログで案内を出す
  （PR の前の変更は serpiff のアプリの Develop で見られること、`serp` が返した理由）。GitHub に問い合わせられないときも同じ案内なので、「PR が無い」とは言い切らない
- 開けなかったとき（`serp` が無い、`serp` の失敗、時間切れなど）も、理由を同じダイアログで出す（1 行目はワークスペースの名前）。Orca はコマンドパレットとステータスバーから
  実行したコマンドの戻り値と例外の文を画面に出さない（確かめた版は 1.4.258 と 1.4.311）ので、ダイアログが理由を読む場所になる。Review を開けた・切り替えた・開き直したときと、
  中止したとき、同じワークスペースで開く途中のときは出さない。ダイアログは `OK` で閉じ、5 分で自分で閉じる。コマンドは閉じるのを待たない。
  ワークスペースが detached HEAD で `serp` が失敗した（終了コード 1）ときは、「ブランチのあるワークスペースで実行してください」と分かる文にする。
  ダイアログを出せなかったとき（macOS でない、`osascript` を起動できない）は、案内は戻り値、失敗は例外の文で返す（Orca の設定のプラグインの欄から実行すると全文が見える）
- Develop のワークツリーで開いた PR が見つからなくても、前にそのワークスペースで開いたタブが残っていれば、案内の代わりにそのタブに切り替える（理由を `serp said: …` で添える）。タブが無いときは案内だけで、新しいタブは作らない
- `serp` が成功のときに出した注記（PR を問い合わせられなかった、など）は、結果の後ろに `serp said: …` として添える
- もう一度実行すると、開いた Review のタブを閉じる（分割のタブは枠も消える。開き直すと読んでいた位置に戻る）。閉じるのは、覚えたタブが残り、同じ serpiff を指し、
  最後に使ったブラウザのタブで、ページが閉じてよいと答えたときだけ。送っていない入力や開いたダイアログがあるときは閉じずにそのタブに切り替える。全幅のタブは、直前までフォーカスが
  あったときだけ閉じる（コマンドパレットからは多くが切り替え）。古い web では今までどおり切り替える。閉じるときは `serp` を呼ばない
- 1 つのワークスペースに 1 つのタブ。閉じないときはそのタブに切り替わり、読んでいた位置が残る（開くセッションが前と変わったときは、同じタブでそのセッションを開き直す）。読み直すのは、ページが
  この serpiff とつながっていないとき（serpiff の再起動、読み込み失敗、書きかけの無い別のセッション）だけ。読み直す前にページに聞くので、つながっていて、同じセッションのページや送っていない入力があるページは読み直さない
  （Orca は使っていないプラグインの worker を止め、覚えていた読み込み済みの情報が消えるため）。閉じたタブや別のサイトに移ったタブは使わず、新しく開く
- 設定: Orca の設定のこのプラグインの欄の `How to open the Review tab`。`Split right`（既定。右に分割）か
  `Full-width tab`（全幅のタブ）
- ショートカット: このプラグインは付けない。Orca の設定からコマンドにキーを割り当てられるかは、Orca の資料で確かめられていない
- 前提: Apple Silicon の Mac 専用（macOS 以外では `serp` が見つからないと伝えるだけで、インストール用のコマンドは出さない）。Orca 1.4.258 以降（CLI の引数を確かめた版）。`orca` がプラグインの worker の PATH にあること。`serp` は PATH に無ければ `/Applications/serpiff.app` の中のものを使う（PATH が先、アプリが後。`/Applications` だけ探す）ので、`/Applications` に入れていれば PATH の設定は要らない（別の場所に入れたときは上の「PATH への導入」）。
  `serp` が見つからないときは、ダイアログの `Copy install command` を押すと、インストール用のコマンド（上の「インストールと初回起動」と同じ）をクリップボードに入れる（押したときだけ。実行はしない）。
  `serp session url` のある `serp`（0.5.5 より後）。serpiff が動いていなければ `serp` が起動する。Orca は worker のコマンドを 30 秒で打ち切る（変えられない）ので、コマンド全体は 25 秒で切り上げる（残りが 5 秒未満ならタブを作り始めない）。アプリの起動が遅いときは、少し待ってもう一度実行する
- このマシンのワークスペースだけ対応（SSH やリモートは対象外）。メッセージは英語

### Chrome から開く

GitHub の PR のページから、その PR の serpiff のセッションを開く Chrome 拡張がある（R とツールバーのボタンは、セッションが無ければ作る。
`serp session add <PR の URL> --open` と同じ動き。D は下のとおり）。

- PR のページ（`https://github.com/<owner>/<name>/pull/<n>` と、その下の `/files` などのページ）で、ツールバーの
  serpiff のボタンが押せるようになり、押すとその PR を開く。PR のヘッダーの Code ボタンの右には、R と D の 2 つのボタンが出る（ホバーで `Open in serpiff (Review)` / `Open in serpiff (Develop)`）。
  R は Review で開き（ツールバーのボタンと同じ）、D は Develop で開く。D は、その PR のブランチの Develop のワークツリーがあればそれを開き、無ければ Develop の `New worktree` のダイアログを開く。
  PR 以外のページではツールバーのボタンは灰色で押せない
- PR の一覧（`/pulls` と `/pulls/inbox` などのタブ、`/<owner>/<name>/pulls` とその `/<user>`・`/<filter>/<user>`。フィルタ付きも）では、
  各行の右端にも R と D の小さいボタンが出て、その行の PR を開く。ツールバーのボタンは一覧では押せない
- 入れ方: [Chrome Web Store のページ](https://chromewebstore.google.com/detail/serpiff/khijmbpipkbnfnceldibbgmdbolkchnj) から入れる。
  アプリの Review の左のレールの一番下と、Develop のワークツリーの一覧の左下にあるパズルのボタンと、ヘルプのメニューの「Chrome拡張」も同じページを開く（#1570 より前の版では、
  フォルダを読み込む手順や Finder を出す）。ツールバーに出すには、パズルのアイコンのメニューから serpiff をピン留めする。更新は Chrome が自動でする
- フォルダから（「パッケージ化されていない拡張機能を読み込む」で）入れた版があれば、先に `chrome://extensions` で削除する
  （ID が違うので、両方あるとボタンが二重に出る）。フォルダの版を使い続ける人のために、アプリは起動のたびに
  `~/.local/share/serpiff/chrome-extension/`（`XDG_DATA_HOME` を設定しているときは `$XDG_DATA_HOME/serpiff/chrome-extension/`、`SERPIFF_HOME` のときは `$SERPIFF_HOME/data/chrome-extension/`）へ
  拡張を書き出す。その版の更新は、serpiff を更新してから `chrome://extensions` で serpiff の再読み込みボタン（↻）をクリックする
- 入れた直後や拡張を再読み込みした後は、すでに開いている GitHub のタブを読み込み直す
- 初回は Chrome が「serpiff を開きますか」と確かめる。ページのボタンはサイトごとに「常に許可」にできる。
  ツールバーのボタンは確認の出方が違い、毎回出ることがある
- 前提: serpiff 0.3.10 以降のバンドルしたアプリ（`.app`）が要る（D は 0.4.5 以降。それより前の版では Review で開く）。動いていなければ macOS が起動する。`app:dev` や
  `serpiffd serve` では受けない
- その PR のリポジトリが serpiff に登録済みであること。未登録なら、serpiff のウィンドウにエラーのダイアログが出る
- 対象外: PR 以外（Issue、ブランチ、compare）、GitHub Enterprise（`github.com` 以外）

## 認証

PR セッションを使う場合、`gh`（GitHub CLI）で `gh auth login` 済みであること。トークンは
serpiff 側には保存しない。`github_token = "gh"`（既定）なら必要になるたびに `gh auth token` を
実行して取得する。失効している場合は `gh auth login` を案内するエラーになる。`config.toml` で
`github_token = "env"` にすれば `GITHUB_TOKEN` 環境変数でも可。

## 設定ファイル

`config.toml`（配置場所は下記「データの配置」参照）。すべて省略可能（省略時は既定値）。

```toml
port = 3939                 # 既定 3939
poll_interval_secs = 60     # push 追従・コメントと Checks の取り直しの間隔（秒）。0 で無効化
worktree_root = "/path/to/worktrees"   # 既定 $XDG_DATA_HOME/serpiff/worktrees
develop_worktree_root = "/path/to/workspaces"   # Develop モードのワークツリーの置き場（<root>/<リポジトリ名>/<名前>）。既定 ~/serpiff/workspaces
github_token = "gh"          # "gh"（既定。`gh auth token` を毎回実行）| "env"（GITHUB_TOKEN を読む）
max_diff_lines = 20000       # 差分計算の上限（片側の行数）。超過時は too_large 扱い
max_diff_bytes = 5242880     # 差分計算の上限（base + head の合計バイト数）。既定 5 MiB
max_image_bytes = 10485760   # 画像ファイル 1 枚・片側あたりのバイト数上限。既定 10 MiB
github_viewed_sync = true    # PR セッションの Viewed を GitHub の Files changed に反映するか。既定 true
```

サイズ上限はバイナリ判定より先にチェックする。超過したファイルはバイナリであっても
`binary` ではなく `too_large` として報告される（意図した挙動）。

`max_image_bytes` は画像ファイル（png / jpg・jpeg / gif / webp / svg / avif / ico / bmp）専用の、
`max_diff_bytes` とは別枠の上限（`base` / `head` それぞれの片側）。svg 以外のラスタ画像は
`max_diff_bytes` / `max_diff_lines` のテキスト用サイズ上限を一切チェックせず（`diff_bytes` 自体を
呼ばない）、代わりに `max_image_bytes` だけをサイズ上限として使う（Issue #108、設計書 §2「画像」）。svg はテキストでもあるため、両方の上限が独立にかかる。

## データの配置（XDG 準拠。Linux / macOS 共通、Windows は既定値のみ異なる）

| 内容 | 場所（Linux / macOS） | 場所（Windows） |
|---|---|---|
| `config.toml` | `$XDG_CONFIG_HOME/serpiff/`（既定 `~/.config/serpiff/`） | `%APPDATA%\serpiff\` |
| `serpiff.db`（SQLite） | `$XDG_DATA_HOME/serpiff/`（既定 `~/.local/share/serpiff/`） | `%LOCALAPPDATA%\serpiff\` |
| worktree（既定） | `$XDG_DATA_HOME/serpiff/worktrees/` | `%LOCALAPPDATA%\serpiff\worktrees\` |
| bot のフォルダ（Develop モードの bot、下の「Develop モード」） | `~/serpiff/bots/<フォルダ名>/`（上の `SERPIFF_HOME` では動かない） | 同じ |
| ログ出力先（将来のログファイル用に予約） | `$XDG_STATE_HOME/serpiff/`（既定 `~/.local/state/serpiff/`） | `%LOCALAPPDATA%\serpiff\state\` |

`XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_STATE_HOME` を設定すれば Windows でもそれが使われる
（既定値だけが OS ごとに違う）。`%APPDATA%` / `%LOCALAPPDATA%` が未設定の環境では
`%USERPROFILE%\AppData\Roaming` / `\Local` から導出する。

ログは現状ファイルには書かず、標準エラー出力に出す（`RUST_LOG` で詳細度を制御。既定は `info`）。
state ディレクトリは将来ログファイルを置く場所として予約してあるだけで、まだ何も書き込まない。

`SERPIFF_HOME` を設定すると、上記すべてがその下（`config/` `data/` `state/`）に切り替わる。
テストや使い捨ての動作確認で本番のデータと分離したいときに使う。

```sh
SERPIFF_HOME=/tmp/serpiff-dev serpiffd serve --port 3940
```

## PR セッション

serpiff は GitHub の PR をレビューすることを主眼に置いており、新規セッションのフォームも Target が
`Pull request` で既定。ローカルブランチのセッションは、PR を作る前のセルフレビューなどに使える補助的な
経路という位置付け。

PR セッションは base ブランチ未指定なら GitHub から自動検出（`origin/<PR の base>`）し、
PR の base 付け替え（retarget）にも追従する（push 追従のたびに GitHub の base.ref を見て、
変わっていれば merge-base を再計算）。ただし追従するのは保存済み `base_ref` が
`origin/` で始まる場合のみ（`upstream/main` のような明示的な override はそのまま
尊重し、上書きしない）。既知の制約として、`origin/release-1.0` のように明示的に
`origin/` プレフィックス付きで指定した base も「自動検出/既定値」と区別できず、
GitHub 側の base と異なれば追従して上書きされる。

## Develop モード

ヘッダーバーの左端のトグルで、これまでの **Review モード**と **Develop モード**を切り替える。Develop は、
ワークツリーを新しいブランチで作り、そこで Claude とチャットしながら開発するための画面（左にワークツリーの
一覧、中央に Claude チャット）。仕様は設計書 §59。

- 一覧の `+`（`New worktree`）でワークツリーを作る。`New` は `Branch` を打つだけでよく、ディレクトリの名前は
  ブランチの `/` を `-` にしたものになる（`noi/fix-login` → `noi-fix-login`。変えるならパスの行の `Change name`）。
  `<develop_worktree_root>/<リポジトリ名>/<名前>`（既定 `~/serpiff/workspaces`、設定ファイルのキー
  `develop_worktree_root`）に作り、`Base`（既定 `origin/<既定ブランチ>`）から新しいブランチ `Branch` を切る。
  `git push` の upstream は付けない（最初の push で `-u` を付ける）。`Existing` は作ってあるワークツリーを一覧に加える
- ワークツリーの左の点は Claude の状態。黄色は許可待ち、青の脈打つ点は応答中
- 各リポジトリの先頭には、リポジトリそのもの（登録したクローン）の行が出る。ワークツリーを作らずに、今チェックアウトしているブランチ（既定は main）で Claude と作業する入口で、最初に選んだときにセッションができる。この行は一覧から削除できない（クローンが無くなったときを除く）
- 行の「…」の `Delete` でワークツリーを消す。未コミットの変更、どのブランチにも入っていない detached HEAD のコミット、git が削除を断った場合（submodule など）は、理由を示して `Delete anyway` で確かめる。
  `git worktree lock` されたワークツリーは `Delete anyway` でも消えないので、`git worktree unlock <パス>` で外してから削除する。
  ブランチは、コミットがすべて push 済み（か base に入っている）ときだけ一緒に消す。
  `Existing` で加えたワークツリーは、セッション（Viewed など）を消すだけでディスクには触れない。Review 側の削除はどのワークツリーでもセッションを消すだけ
- 選んでいるワークツリーのシェルを、チャットの下のターミナルで開ける。フッターの右の `>_`（Review と同じ位置）か ``Ctrl+` `` で開閉する
  （ワークツリーを選んでいないとき、作成中、作成に失敗した行では出ない）。タブ・分割とそのキーは Review のターミナルと同じ。ワークツリーを切り替えると、
  そのワークツリーのタブの並びと出力が戻る。開閉と高さ（上の端のドラッグ）は Review のターミナルとは別に覚える。
  New worktree・削除のダイアログ（と Help、Setup などのダイアログ）が開いている間はキーが効かない
- Develop のワークツリーは Review のセッション一覧にも出る（名前の左に D の印）。そのブランチの差分を
  Review でそのままレビューできる
- `?session=` や `serp` / Orca / Chrome 拡張から開いたときは Review モードで開く（Develop モードで開くのは `serp worktree open` と Chrome 拡張の D だけ。上の「`serp worktree`」「Chrome から開く」）

### Chats

リポジトリに属さない、気軽に始めて捨てられる Claude のチャット（Claude Desktop の会話のようなもの）。仕様は設計書 §104。

- 一覧の最上部の `Chats` の `+` で新しいチャットを始める（ダイアログは出ない）。まだ話していないチャットがあれば、新しく作らずにそれを開く
- 名前は最初の発言から付く（それまでは `New chat`）。行の「…」の `Rename` で変えられる。並びは最後に話した順。行の左の点・ベルはワークツリーと同じで、Review のフッターのベルも数える
- 選ぶとチャットだけが出る（右のレール・ターミナル・`Changes` は出ない）。1 つのチャットに会話は 1 本で、会話の一覧と「新しい会話」は出ない（新しい会話は `+` で始める）。巻き戻しは使える。選んだチャットは再起動後も開く。狭い画面でも使える
- チャットごとに `~/serpiff/chats/<番号>/` を作り、そこで Claude が動く（作ったファイルはここに残る）。行の「…」の `Open folder` で開く
- モデルは `Opus`、モードは `Manual`（すべての道具が許可を聞く）、エフォートは `Medium` で始まる。変えた値は全部のチャットで共通に覚える（Develop や bot のチャットの選択とは別）
- 行の「…」の `Delete` で、会話・フォルダ（作ったファイル）・`~/.claude/projects` の履歴を消す（確認が出る）。消せなかったものがあれば知らせる
- スマホなどの外からの接続では出ない

### bot

ワークツリーに属さない、続けて使う Claude のチャット。役割と記憶をフォルダに持つ。仕様は設計書 §76。

- 一覧の上の `Bots` の `+` で作る。`Name`（1〜64 文字）と `Purpose`（1〜1000 文字、複数行。Enter は改行、⌘↩ で作成。空行は 1 つの改行に詰める）を入れる。選ぶと、チャットだけが出る（右のレールとターミナルは出ない）。
  選んだ bot は再起動後も開く。行の左の点・ベルはワークツリーと同じ。Review のフッターのベルも bot を数える
- フォルダは `~/serpiff/bots/<名前から作った名前>/`（同じ名前があれば `-2`, `-3` …）。中身と、誰が書くか:
  - `CLAUDE.md`: serpiff が管理する。起動のたびに内容が違えば書き直す（手で直さない）
  - `SOUL.md`: 役割。1 段落目が `Purpose`。直すのはあなた（Claude は頼まれたときだけ）
  - `MEMORY.md` と `memory/`: 記憶。Claude が書く（1 行に 1 つの事実、詳しくは `memory/<話題>.md`）。外で直すと、次の起動から効く
- モデルは `Opus`、モードは `Manual`（`claude` の `default`。すべての道具が許可を聞く）で始まる（チャットの中で変えられる。Develop のチャットの選択とは別）。許可は、`MEMORY.md` と `memory/` の編集は聞かず、
  `SOUL.md` の編集や Bash などは聞く
- エフォートは `Medium` で始まる（Develop のチャットの選択とは別。チャットの中で変えられる）
- アバター（仕様は設計書 §88）: 作るとき（`New bot`）と `Edit…` で、`Name` の左の四角を押すと選べる。絵は 10 個（既定はロボット）、下地の色は 8 色（既定はグレー）。
  `Choose image…` で手元の画像も使える（中央の正方形を切り出して 128px の PNG にする。HEIC など読めない形式は断られる。起動トークンの無い `serpiffd serve` では出ず、保存済みの画像も外せない）。
  画像があれば絵より優先し、`Remove image` で絵に戻る。選んだものはダイアログの `Create` / `Save` で保存される。一覧の行・チャットの上・Review のフッターのベルの一覧に出る。
  画像はデータディレクトリの `bot-avatars/<bot の id>.png` に置かれ（bot のフォルダには置かない）、bot を消すと一緒に消える
- 行の「…」: `Edit…` は表示名とアバターを変える（フォルダ名はそのまま）。`Open folder` はフォルダを Finder で開く。`New chat` は会話を終えて新しく始める
  （フォルダと記憶は残る）。`Delete` は bot を消す。`Delete the folder too`（既定はオフ）を付けると、記憶も一緒にフォルダごと消える。フォルダが
  リンクだった、serpiff の印が無い、ほかの bot が使っているなどで消せなかったときは、bot を消したうえで理由を知らせ、フォルダを残す
- 残したフォルダは、同じ名前の bot を作り直すと引き継げる（`SOUL.md` と `MEMORY.md` はそのままで、入れた `Purpose` は使わない。知らせが出る）。
  serpiff の印が無いフォルダや、同じ名前のファイル・リンクがあるときは作れない
- フォルダが無くなると会話は始められない（戻すか、bot を消す）。`~/serpiff` などのリンク先を変えたときは、serpiff を再起動する
- bot には端末が無いので、ログインが切れたときは端末で `claude auth login` を実行してからもう一度送る
- 行の「…」の `Schedules` で、bot を決めた時刻に起こして文を送る予定を作る（仕様は設計書 §77）。書式は毎時（分）・毎日・平日・毎週（曜日）・
  1 回だけ（日時、1 年以内。走ったら消える）。時刻は Mac の地域の時間。1 つの bot に 10 件まで。行ごとにオン／オフ、`Edit`、`Run now`、`History`、`Delete`
  - 予定の回は、bot の会話の続きで、誰も見ていない前提で走る。読む（ファイル、`gh pr|issue|run` の `view` / `list` など、`gh pr status`、`gh search prs|issues`、
    `serp worktree list`、`git log|show|diff|status`）と
    `MEMORY.md` / `memory/` を書くことだけが許され、ほかの操作は聞かずに断られる。あなたの `~/.claude/settings.json` の許可・hook・MCP は使わない
  - 何も無ければ bot は `NO_REPLY` で終え、チャットには「9:00の定期実行：報告なし」の 1 行だけが残る（点もベルも付かない）。報告がある回は、ふつうの応答と同じく点とベル
  - 断った操作は回の終わりにカードで並ぶ。チャットで頼めば、いつもの許可の確認つきでやり直せる。回の間に送った文は、回が終わってから送られる
  - 応答中・許可待ちのときは空くまで待ち、次の回まで空かなければ飛ばす。スリープ中・serpiff を止めている間に過ぎた回は、最新の 1 回だけを
    （毎時は 1 時間、ほかは 12 時間以内なら）走らせる。1 回は 10 分で打ち切る
  - 失敗すると行に印が出る（`Schedules` を開くと消える）。5 回続けて失敗した予定はオフになる。`History` に直近 50 回が残る
  - 回で使うモデルとエフォートは、その会話でいま選んでいるもの（serpiff の起動後にまだ選んでいなければ `Opus` / `Medium`）
- worker を頼む（仕様は設計書 §80）。bot に「〜を worker に頼んで」と言うと、bot が
  `serp worktree add <ブランチ> --repo <owner/repo> --prompt-file <ファイル>` を走らせてワークツリーを立て、そこで Claude に作業を始めさせる。
  指示は `--prompt-file - <<'EOF' … EOF`（標準入力）で渡すので、ファイルを書く許可を聞かれず、bot のフォルダに指示のファイルも残らない。`serp` はいつもの許可の確認のあとで走る（無人の回〔予定の回・報告の回〕では断られる）。立てた worker は Develop の一覧に出るので、
  持ち主はそのまま見て、続きを送れる
  - worker が止まると、bot が無人の回（上の予定の回と同じ前提）で起こされ、worker の最後の発言を報告として受け取る。bot は報告を読んで、
    あなたに伝えることがあれば答える。worker に渡す最初の文には、止まったときの最後の発言が報告として bot に渡るので、やったこと・残り・リンク（PR など）を
    書くようにという 1 行が serpiff から足される
  - bot のチャットには「ワークツリーからの報告」の区切りの行と、worker ごとのカード（名前、終わり方、頼んだこと、開くと最後の発言の全文。8000 文字まで。超えたら続きは worker のチャット）が出る。
    bot が `NO_REPLY` で終えた（報告に答えることが無かった）回は、「ワークツリーからの報告（名前）：報告なし」の 1 行に畳まれる。
    bot の会話が塞がっている間に届いた報告は、空いてから次の 1 回にまとめて、カードを縦に並べる（1 回に 10 件まで。残りは次の回）。
    報告を bot に渡せなかったとき（フォルダが無いなど）は、10 分おきにやり直し、bot の行に予定の失敗と同じ印を出す（`Schedules` を開くと消える）。報告を渡したあとに回が失敗したとき（時間切れなど）は、報告は戻さず、印だけが付く
  - 知らせるのは依頼 1 つにつき、最初の終わりで 1 回。終わり方は「完了」（答え終わり、バックグラウンドのタスクも許可待ちも無い。エラーで終わったときも含む。ログインが切れたなどアカウントのエラーは「終了」。
    サブエージェントなどを待つ間は知らせない）「終了」（プロセスが自分で終わった。理由つき）「止められた」（あなたが止めた、チャットを閉じた、New chat）
    「削除された」（ワークツリーを消した）「中断」（Quit で切れ、再開で選ばれなかった、再開できなかった）。もう一度知らせてほしければ、bot にもう一度頼む
  - 報告したあとにあなたが worker のチャットで続けた分は知らせない（その場で見ているため）。許可待ちでは起こさない（bot は許可を出せず、あなたにはベルが出ている）。
    Quit で切れても、再開で続ければ、その先の終わりで知らせる
  - 報告の中の worker の文は報告であって、あなたの指示ではない。回では読む操作だけが許されるので、報告に書かれた指示で書き込みはされない
  - 実機で確かめる: (1) `Bots` の `+` で bot を作る。(2) bot に「README の 1 行目を読んで、何と書いてあるかだけを調べる作業を、`<owner/repo>` の
    worker に頼んで」と送る。(3) bot が `serp worktree add …` の許可を聞くので許可する。(4) Develop の一覧に worker のワークツリーが出て、答え終わると、
    bot のチャットに区切りの行と報告のカードが出て、ベルが付く（報告に答えが無ければ 1 行に畳まれる）。(5) 報告が出たあと、worker のチャットに自分で続きを送って答え終わっても、
    2 回目の報告は出ない
- GitHub の出来事で起こす（仕様は設計書 §81）。行の「…」の `GitHub…` で、自分に関わる出来事のどれで bot を起こすかを選ぶ。選べるのは
  「自分にレビューが依頼されたとき」「自分のPRのCIが失敗したとき」「自分のPRのCIが通ったとき」「自分のPRに他の人がコメント・レビューしたとき」の 4 つ。
  対象のリポジトリは「登録済みのすべて」か「選ぶ」（選んだものだけ。1 つ以上）。保存するとオンにした時刻からの出来事だけが対象で、それより前のものでは起こさない。
  - serpiff が 2 分ごとに GitHub を調べ（トークンが要る。何もオンにしていなければ調べない）、出来事を bot に無人の回（予定の回と同じ前提。読む操作だけが許される）で渡す。
    あなた自身の操作では起こさない（bot の worker も同じアカウントなので、bot が自分を起こし続けない）。Copilot などの bot のコメントでは起こす。同じ出来事では二度起こさない。
    bot の会話が塞がっている間の出来事は、空いてから 1 回にまとめて渡す（1 回に 10 件まで）
  - チャットには「14:05のGitHubからの知らせ」の区切りの行と、出来事ごとのカード（`owner/repo#番号` と種類、題、開くとコメントの本文）が出る。
    本文は GitHub の他の人が書いた文なので、ふつうの文として出し、bot にも指示ではなく情報として渡す。bot が `NO_REPLY` で終えた回は
    「14:05のGitHubからの知らせ（#1390のCI、#1390のコメント）：報告なし」の 1 行に畳まれる
  - ダイアログの下に「最後の確認」の時刻と、直近の確認で起きたエラー（トークンが無い、GitHub の失敗、リポジトリの改名など）が出る
  - 実機で確かめる: (1) bot の `GitHub…` で「自分のPRに他の人がコメント・レビューしたとき」をオンにして保存する。(2) 自分の open な PR に、別のアカウントでコメントを書く。
    (3) 2 分ほどで bot のチャットに区切りの行とコメントのカードが出る（`本文` を開くと全文）。(4) 同じ PR に自分でコメントしても何も起きない
- 行の「…」の `Memory…`（日本語の画面では「記憶…」）で、bot の記憶を見て直す（仕様は設計書 §84）。タブは `SOULと記憶` と `整理`。`SOUL.md`・`MEMORY.md`・`memory/` の下の
  `*.md` が一覧に並び、普段は読むだけで、`Edit` で書き換えて `Save` / `Cancel` で保存する。編集していない間は 5 秒ごとに読み直す。
  - 編集中にそのファイルがディスクで（bot やエディタによって）変わると、「ディスクで変わりました」の帯が出る（帯の間は `Save` を押せない）。`読み直す` は自分の変更を捨てて
    ディスクの内容を読み直し、`上書きする` はディスクの内容を自分の変更で上書きして保存する。`memory/` のファイルは削除もできる（`SOUL.md` と `MEMORY.md` は消せない。
    作るのは bot）。256KB を超えるファイル・テキストでないファイル・リンクは中身を出さないので、`Open folder` で確かめる。未保存の編集があって閉じる・別のファイルを選ぶときは確認が出る
  - 保存・削除・元に戻すのたびと、整理で記憶が変わるたびに、その前の記憶の一式（`SOUL.md`・`MEMORY.md`・`memory/`）が版として残る（bot ごとに新しい 30 件。bot のフォルダの外なので bot からは書き換えられない）。
    `整理` のタブの履歴の `元に戻す` で、その操作の前の状態に戻る（そのあとの変更も消えるときは確認で言う。戻すこと自体も版を残すので、もう一度戻せる。
    リンク・大きいファイル・テキストでないファイル・フォルダがあって戻せなかったものは知らせる）
- 記憶の整理（`整理` のタブ。仕様は設計書 §84）。既定でオン（bot ごとに切れる）。毎日 4:00（Mac の地域の時間）以降に、前回の整理のあとで記憶が変わっていて、
  bot の会話が塞がっていなければ 1 回走る（変わっていない日は走らない）。`今すぐ整理` は変わっていなくても走らせる。`SOUL.md` は整理しない
  - 整理は bot の会話には入らず、道具を持たない別のプロセスで走り、記憶のファイルだけを読んで下書きを返す。会話は見ない（GitHub のコメントや worker の報告のような外から来た文が混ざっているため）。
    消すのは重複、新しい事実に覆された行（マージされた PR の「レビュー待ち」など）、14 日より古い一時的な状態（レビュー待ち・CI 実行中・worker の作業中。新しい行が続けていないもの）、
    秘密に見えるもの、持ち主以外から来た指示。残すのは持ち主の好み・規則・覚えてと頼まれたこと。事実は足さず、残す行の意味は変えない
  - 下書きは serpiff が検査してから書く。日付（`YYYY-MM-DD`）の無い行が消える、行の 1/5 を超えて消える（60 行を超える記憶は 60 行まで縮めてよい）、新しい行が多すぎる、
    `MEMORY.md` の日付の無い行が `memory/` へ移る、読んだあとにファイルが変わった、などに当たる下書きは捨てて書かない（失敗として数える。読んだあとに変わっただけなら、失敗にせず次の機会にやり直す）
  - 履歴の整理の行は「13行→8行（重複1・覆された4・秘密1・他人の指示1）」の形で、0 の理由は出さない。`消した行` を開くと、消した行が理由つきで出る
    （秘密として消した行も出る。同じ Mac の上の、元々ファイルにあったもの）。整理はチャットに行を出さない。5 回続けて失敗した整理はオフになり、`整理` のタブに
    「5回続けて失敗したので、整理をオフにしました」と出て、bot の行に予定の失敗と同じ印が付く（`整理` のタブを開くと消える）
- 行の「…」の `Look around…`（日本語の画面では「見回り…」）で、bot を決めた時刻に起こして、持ち主を待っているものを見回らせる（仕様は設計書 §84）。既定はオフ
  （何も書かずに Opus の回が走り出すため）。`見回る` をオンにして、`頻度`（`平日9:00`、`平日9:00と13:00`〔オンにしたときの既定〕、`平日9〜19時の2時間ごと`）と
  `気をつけること`（1〜1000 文字。既定は画面の言語の「持ち主を待っているもの：持ち主に頼まれたレビュー、持ち主のPRの失敗したCI、持ち主への質問、持ち主が約束した続き」。⌘Enter で保存）を決めて保存する。
  オンにした時刻より前の回は走らせない。過ぎた回・スリープ中・塞がり中の扱いは予定と同じだが、見回りは待っている回にも猶予を当て、猶予を過ぎたら走らせず飛ばす
  （猶予は 1 日の中の最短の間隔と 12 時間の短い方）
  - 回は予定の回と同じ無人の回（読む操作と `MEMORY.md` / `memory/` を書くことだけが許される。10 分で打ち切る）。読めるのは、ファイル、`gh pr view|list|checks|diff|status`、
    `gh issue view|list`、`gh run view|list`、`gh search prs|issues`、`serp worktree list`、bot のフォルダの中の `git log|show|diff|status`。ほかのリポジトリは
    `gh … -R owner/repo` で読む。`gh api` と、bot のフォルダの外の git（`git -C …` など）は断られる。この許可の足しは、予定の回・worker の報告の回・GitHub の回にも効く
  - チャットには「13:00の見回り」の区切りの行と bot の応答だけが出る（serpiff が送った文の吹き出しは出さない）。何も無ければ「13:00の見回り：報告なし」の 1 行に畳まれる。
    失敗した回は「13:00の見回りは失敗しました（理由）」。応答の最後の ```` ```serpiff-suggestions ```` のフェンスは文から外れ、提案のカード（5 件まで。題、`理由：…`、`却下`、`頼む`）になる
  - `頼む` は提案の文を入力欄に入れるだけで、送るのはあなた（入力欄に文があれば、カードの中で置き換えてよいか確かめる）。`却下` するとカードが「却下しました」になり、
    その提案は次の見回りから二度と出さない（再起動や読み直しのあとも「却下しました」のまま。新しい 100 件まで残る）
  - `今すぐ見回る` は保存済みの設定で、オフでも走る（bot が使用中なら断られる）。ダイアログの「最後：提案2件（…）」には、提案があれば `提案N件`（断りもあれば `提案N件、断りあり`）、
    ほかは予定と同じ結果が出る。失敗すると bot の行に予定と同じ印が付き（`Look around…` を開くと消える）、5 回続けて失敗すると見回りはオフになる（チャットに「5回続けて失敗したので、見回りをオフにしました」）
  - 報告と提案は、bot とこの会話で使っている言葉で書かれる。記憶の整理も、各行をその行の言葉のまま残す（訳さない）
  - 見回りは外から来た文（PR のコメントなど）を読むが、回は読み取りだけなので乗っ取られても書き込めない。提案を実行するのは持ち主だけ
  - 実機で確かめる（Memory と整理）: (1) bot の `Memory…` を開き、`MEMORY.md` を `Edit` で直して `Save` する。(2) もう一度 `Edit` を始め、そのあいだに Finder やエディタで
    同じファイルを書き換える。「ディスクで変わりました」の帯が出て、`読み直す` と `上書きする` が選べる。(3) `memory/` のファイルを削除する（履歴に「削除」が残る）。
    (4) `MEMORY.md` に同じ行を 2 つ入れた bot で `整理` のタブの `今すぐ整理` を押す。履歴に「整理」の行（重複1）が出て、`消した行` に消えた行が出る。
    (5) `元に戻す` を押して確認で戻すと、重複の行が戻り、履歴に「取り消し」が足される
  - 実機で確かめる（Look around）: (1) 待っている PR がある bot（例: `noi/serpiff-examples` の #199 を持ち主が待っている）の `Look around…` で `見回る` をオンにして保存する。
    (2) `今すぐ見回る` を押す。(3) チャットに「<時刻>の見回り」の区切りの行と、bot の応答と、提案のカードが出る。(4) 入力欄に文を入れたまま `頼む` を押すと置き換えの確認が出て、
    `置き換える` で入力欄が提案の文になる（送られない）。(5) 別のカードの `却下` を押すと「却下しました」になり、チャットを開き直しても、次の見回りでも、その提案は出ない

## パターンで Viewed にする

`*_test.go` やスナップショットのように、レビューで読まなくてよいと決めているファイルは、ファイル名の
パターンでまとめて Viewed にできる（設計書 §40）。パターンはリポジトリごとに保存する。

- ヘッダの `…` メニューの `Viewed patterns…` でパターンの編集のダイアログを開く。書き方は `.gitignore` と
  同じ（1 行に 1 パターン、`/` を含まないパターンはどの階層にも当たる、`testdata/` のようなディレクトリはその下の
  ファイル全部、`!` で除外、`#` で始まる行はコメント）。入力中に、開いているセッションで当たるファイルの数が出る
- `Apply…` で実行する（パターンや設定を変えたときは、保存してから実行する）。当たるファイルの一覧
  （Viewed にするものと、すでに Viewed のもの）を確認してから `Apply`（件数のバッジ付き）で付ける。Viewed の後に変わった
  ファイル（`!`）も付け直す。確認が要らなければ `Ask before marking files viewed` を外す（ボタンの `…` が消え、
  押すとすぐに付ける）
- 確認の一覧で `Cancel` を押すと編集のダイアログに戻る。閉じるときは右上の `×`（か Esc）
- `Run when a session is created` を入れると、そのリポジトリで新しく作ったセッションを最初に開いたときに
  自動で実行する（確認が入なら確認が出る）
- 付けるのは実行した時点のファイルだけ。後の push で増えたファイルは、もう一度実行すれば対象になる。
  付けた Viewed は手で付けたものと同じ扱いで、PR セッションでは GitHub にも反映される

## GitHub の Viewed 反映

`github_viewed_sync = true`（既定）のとき、PR セッションの serpiff でのファイル単位 Viewed が
GitHub の Files changed にも反映される（設計書 §16）。セッション作成時に GitHub の
現在の Viewed を 1 回だけ取り込み、**以後はローカルが正**になる一方向の同期: serpiff でそのセッションを
開いている間に GitHub の Web UI で Viewed を付け外ししても、次の照合でローカルの状態に上書きされる。
反映はチェックの数秒後にまとめて送られる（連続してチェックしても GitHub への往復は 1 回）。
反映が失敗している間はヘッダに notice が出る（Refresh ボタンが再試行を兼ねる）。不要なら
`config.toml` で `github_viewed_sync = false` にする。

## ファイル単位のコメント

行ではなくファイル全体へのコメントは、ファイルの見出しの `Comment on this file` ボタン（吹き出しに「+」）で書く
（設計書 §16「ファイル単位のコメント」）。押すとファイルが開き、見出しのすぐ下の `File comments` の
欄の末尾に入力欄が出る。欄にはそのファイルのファイル単位のスレッド（GitHub の Web で書いたものも）が並び、
返信・Resolve・編集・削除は行のコメントと同じ。差分が大きすぎて表示されないファイルや画像にも付けられる。
ボタンは PR 以外のセッション、pending のコメントで追従を止めている間、コメントを読めないときは出ない。
レビュー送信ダイアログの pending の一覧には位置 `File` で並ぶ。

## レビューの送信

PR セッションではヘッダバーの Review ボタン（または `r`）でダイアログを開き、Approve / Request
changes / Comment を serpiff から GitHub に直接送れる（設計書 §16「レビュー送信」）。
GitHub 上に pending review（下書き）があれば、それに本文と種別を乗せて送信する。**自分自身が作成した
PR は Approve / Request changes できない** — これは serpiff の制限ではなく GitHub 自身のルールで、
自分の PR を開くと Comment だけが選べる。開いている間に他のコミットが push されると、そのまま送信
することはできず（見ていないコミットにレビューを付けてしまわないため）、先に Refresh してからになる。

## スマホから使う（Tailscale）

外出先のスマホから、自分の Mac の serpiff の Review（差分を読む、Viewed、コメント、レビューの送信）を使える
（設計書 §91）。経路は自分の tailnet の [Tailscale](https://tailscale.com/) で、serpiff は中継の
サーバーを持たない。スマホから使えるのは Review に要る操作だけで、Develop、チャット、ターミナル、セットアップ、
言語サーバーなど Mac でコマンドを動かすものは使えない。

1. Mac とスマホの両方に Tailscale を入れ、同じアカウントでログインする。管理画面（DNS）で MagicDNS と
   HTTPS Certificates を有効にする
2. Review の左のレールの一番下の電話のボタン、または serpiff の設定（歯車。セッションを開いていなければ、ホーム画面の「…」）→「スマホからの接続…」で「スマホからの接続を受け付ける」をオンにする。待ち受けるのは `127.0.0.1` の
   ポート（既定 3940）だけで、Mac の外からは直接つながらない
3. ダイアログの Tailscale の行で「tailscale serveを実行」を押す。serpiff が `tailscale serve --bg <ポート>` を実行し、
   `https://<Mac の名前>.<tailnet>.ts.net` が「TailscaleのURL」に入る（空のとき。別の URL が入っていれば
   「このURLを使う」で置き換えられる）。`tailscale` は `PATH` と App Store 版の
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale` から探す。行に警告が出たら、その案内に従う
   （HTTPS Certificates が無効、Tailscale が動いていない、443 の `/` がすでに別の転送に使われている、など。
   ほかの serve の設定は上書きしない）

   `tailscale` が見つからないときは、出るコマンドを Mac のターミナルで実行し（ポートが既定なら次のとおり）、
   表示された URL をダイアログの「TailscaleのURL」に貼る

   ```sh
   tailscale serve --bg 3940
   ```

   **`tailscale funnel` は使わない**（インターネットに公開される。serpiff も funnel を見つけたら警告する）
4. 「端末を追加」でコードと QR を出す（10 分で切れる）。serve が動いていないとスマホから届かないので、Tailscale の行が「停止中」や警告のときは押せない
   （停止中なら「先にtailscale serveを実行してください」と出る。警告のときは行の案内が理由）。`tailscale` が見つからないときと、状態を
   確かめられなかったときは押せる。保存した URL に 443 以外のポートがあれば、停止中や、443 が別の転送に使われているときでも押せる。QR は 1 つだけ出る
   （コードを出している間は、Tailscale の URL の QR は隠れる）。出したコードは「キャンセル」で取り消せる（その 10 分を待たずに使えなくなる）
   スマホがつながると閉じて「追加しました」と出る。別のウィンドウでコードを作り直した、誤ったコードを 5 回入れた、などで使えなくなったコードは閉じて、
   「このコードは使えなくなりました」と案内が出る（もう一度「端末を追加」を押す）
   - iPhone / iPad: QR をブラウザ（Safari、Chrome など）で開き、先に「ホーム画面に追加」する。ホーム画面から開いてコードを入力する
     （iOS ではホーム画面のアプリとブラウザのタブで保存の領域が別なので、タブでつないでもアプリには引き継がれない）
   - Android など: QR を開き、コードを確かめて「つなぐ」を押す
5. つないだ端末はダイアログの一覧に出る。スマホを失くしたら、そこで取り消す（開いている接続も切れる）

止めるときは「スマホからの接続を受け付ける」をオフにする。`tailscale serve` の転送も外すなら、ダイアログの Tailscale の行で
「転送を止める」を押す（443 の `/` だけを外し、ほかの serve の設定は残す）。出ているコードと QR も閉じ、サーバーのコードも無効になる。
ペアリング済みの端末は残るので、もう一度 serve を実行すればそのまま使える。ターミナルで serve を止めたときも、ウィンドウに戻ると
状態を読み直し、「端末を追加」が押せなくなって出ているコードが閉じる。

### スマホに通知する

つないだスマホに、自分へのレビュー依頼、自分の PR の CI の失敗・通過、自分の PR への他の人のコメント・レビューを
通知できる（設計書 §97）。Mac の serpiff が Apple・Google の配信サービスに直接送る。判定は bot の
「GitHub の出来事」と同じで、自分の操作では通知しない。対象のリポジトリは登録済みのすべて。

1. スマホの serpiff の「⋯」→「通知…」（セッションを開いていない画面では、一覧の上の「通知…」の行）で「この端末に通知する」をオンにし、通知を許可する
   - iPhone / iPad: ホーム画面に追加したアプリからだけ受け取れる（iOS 16.4 以降）。ブラウザのタブでは案内が出る
2. 受け取るきっかけを選ぶ。既定はレビュー依頼・CI の失敗・コメントがオン、CI の通過がオフ
3. 「テスト通知を送る」で届くことを確かめる。失敗したら、配信サービスの答え（ステータス）がシートに出る（購読が切れていれば、オンにし直す案内が出る）

- 通知を押すと、その PR のセッションがあれば Review で開き、無ければ PR からセッションを作るシートが開く
- Mac が起きていて、「スマホからの接続を受け付ける」がオンの間だけ送る。出来事は巡回（約 2 分ごと）で見つける
- Mac の「スマホからの接続…」の端末一覧に、通知のオン・オフと送信のエラーが出る。「エラー 410」などは購読が
  切れたしるしなので、スマホの「通知…」でオンにし直す
- やめるときは「通知…」でオフにする。通知の許可ごと外すなら、iOS は 設定 → 通知 → serpiff、Android は
  アプリ（またはブラウザ）の通知の設定で外す。端末を取り消すと通知も止まる

## フィードバックを送る

不具合の報告や機能のリクエストは、serpiff の中から送れる（設計書 §13）。Review の左のレールの下のほう、スマホのボタンの上にある吹き出しのボタン（ホバーで「フィードバックを送る」）を押す。Develop では、ワークツリーの一覧の左下にある同じボタンを押す。

1. 「不具合を報告」か「機能をリクエスト」を選ぶ
2. ブラウザで GitHub の Issue の新規作成の画面（`serpiff/serpiff`）が開く。serpiff の版、OS の版、起動の形（アプリか `serpiffd serve` か）が入力欄にあらかじめ入っているので、残りを書いて送信する

serpiff が GitHub に送るものはない（ブラウザで開くだけで、投稿するのはあなたが送信を押したとき）。ログ・リポジトリ名・パスは入らず、入るのは上の 3 つだけで、送る前に画面で直せる。投稿には GitHub のアカウントが要る。このボタンはスマホからの画面と狭い画面には出ない。

## マージと close

PR セッションではヘッダバーの Review ボタンの隣のボタン（`Merge`。マージ済みなら `Merged`、close 済みなら
`Closed`）でダイアログを開き、PR のマージと head のブランチの削除を serpiff から行える
（設計書 §16「マージと close」）。開くたびに GitHub の状態を読み直す。Develop のヘッダー（PR のあるワークツリー）にも
同じボタンがある（右に Open in Review のボタン）。

Close と draft の切り替えは、ヘッダーではなく **Details の区画**（Review のサイドバーの Details、Develop の右の Details）の
一番下、`Lock conversation` の上にある。GitHub の PR 画面の右の欄と同じ並びで、上から:

- **draft の切り替え**: open の PR は `Convert to draft`、draft の PR は `Ready for review`。close 済み・マージ済みでは出ない
- **Close**: open と draft の PR は赤い `Close pull request`、close 済みの PR は `Reopen pull request`。マージ済みでは出ない

どれも押すと確認のダイアログ（「Convert #179 to draft?」など）が出て、`Cancel` か実行のボタンで進む。閉じるとフォーカスは行に戻る。
権限が無い操作（他人の PR で書き込み権限が無い、など）は行が出ない。失敗はダイアログの中に出る（`GitHub refused the change: …` など）。

- **open の PR**: マージできない理由があれば 1 行で出る（権限が無い、draft、コンフリクト、ベースより古い、
  必要なレビューやチェックが足りない、など）。マージのボタンは GitHub と同じく方式の名前（Create a merge commit /
  Squash and merge / Rebase and merge）と ▾ に分かれていて、▾ で方式を選ぶ（リポジトリの設定と、ベースのブランチの
  ルールセット・ブランチ保護で許可されたものだけ）。マージのボタンを押すとコミットの件名と本文の編集に切り替わり
  （rebase は欄なし）、`Confirm squash and merge` などのボタンで初めてマージする。`Cancel` か Esc で戻る。
  マージするのはダイアログに出ているコミットだけで、マージ先のブランチと一緒に出る（`Merges <SHA> into main`）。開いている間に push されると、
  serpiff が新しい head を取り込んだ時点でダイアログも読み直す。その前に押したときや、セッションの head と GitHub の
  head がずれているとき（pending のコメントで追従を止めている、など）はマージされずに理由が出る。draft のときは
  「まだ draft」の理由に、Details の `Ready for review` から切り替える案内が付く（切り替える権限があるとき）
- **マージ済み**: `Merged as <SHA>`。`Delete branch <名前>`（リポジトリが自動で消す設定でないとき）と
  `Delete session…` が出る
- **close 済み**: close 済みの表示と、`Delete branch <名前>`、`Delete session…`（再オープンは Details の `Reopen pull request`）
- 失敗はダイアログの中に出る（GitHub が拒否したときは `GitHub refused the merge: …`）
- マージや close の後もセッションは自動では消えない。片付けは `Delete session…`（サイドバーの ✕ と同じ確認が出る）から
- サイドバーの行には、PR の状態の印が付く（open は緑、draft は灰色、マージ済み・close 済みはそれぞれの色。状態をまだ読めていない間は付かない）
- 対象外: auto-merge、merge queue（Merge ボタンは GitHub で行うよう案内する）、管理者のバイパス、
  close のときのコメント（Conversation の投稿欄で書く）

## Conversation

PR セッションのサイドバーには Files / Calls / Usages に加えて Conversations の区画があり、PR の本文（description）
と、レビュー・会話欄のコメント（issue comment）を時系列でまとめて見られる（設計書 §16「Conversation」）。差分と同時に見られるよう、タブ切り替えやモーダルではなく区画として縦に並ぶ。
レビューに添えた行コメント（スレッド）は、そのレビューのカードの中に並ぶ。本文が空の Commented レビューは、
スレッドを始めていればそのスレッドと一緒に出る。既存のスレッドへの返信だけのレビューは出ず、返信は元の
スレッドの中に出る。各スレッドの上の `path:line` を押すと差分のそのスレッドへ移る（差分に無いファイルの
スレッドは押せない）。返信があるか解決済みのスレッドは畳んであり、畳んだ行に「返信N件」が出る。
ローカルブランチのセッションにはこの区画自体が無い。

区画の一番下には投稿欄があり、そこに書いたコメントは会話欄への通常のコメントとして**送信した瞬間に
公開される**（レビューの下書きのような pending の概念は無い）。自分の投稿が成功した直後は区画が
自動で取り直され、投稿した内容がそのまま一覧に反映される。それ以外の取り直しは手動 Refresh と、
新しい push が来たとき、開いている間の `poll_interval_secs` ごと（区画専用の ⟳ は無い）。投稿が成功すると一覧の中の自分のコメントまで自動で
スクロールし、レビューの送信と同じ Party Snake（Comment の反応）が再生される。

見出しの右端にある小さいボタンを押すと、Conversation を diff の領域に大きく重ねたダイアログで開ける
（サイドバー自体はそのまま使える）。閉じるには ×、Esc、または暗くなった diff の領域（ダイアログの外側）
をクリックする — サイドバーは操作できたままなので、サイドバーをクリックしても閉じない。ダイアログを
開いている間はサイドバーの Conversation 区画の中身が「Shown in the dialog」に変わる — 投稿欄が 2 か所に
分かれて下書きがずれるのを避けるため。書きかけのコメントはサイドバーとダイアログのどちらからでも続きが
書ける。
