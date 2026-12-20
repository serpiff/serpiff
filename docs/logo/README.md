# serpiff のロゴ

蛇に見立てた S が差分を睨む。ことわざ「蛇に睨まれた蛙」の蛙を、差分の 2 行
（− が長く + が短い）に置き換えたもの。

| ファイル | 用途 |
| --- | --- |
| `../../web/public/favicon.svg` | ブラウザの favicon。OS のカラースキームで蛇と行の色が切り替わる。目は本当の穴なので背景を選ばない |
| `../../web/public/all-viewed.svg` | 差分ペインの「全部 Viewed にした」印。favicon と同じ枠で、蛇は笑った目、差分の 2 行の場所に削除色の C と、その中に追加色のチェック（チェックの長い腕は C の開口から外へ抜ける）。3.8 秒ループで動く: C が逆向きに描かれ、チェックが描かれ、しまってあった舌が出てピロピロして戻り、両方消えて一拍置いて繰り返す（Issue #78）。体は揺らさない |
| `../../web/public/sleeping.svg` | サイドバーの `EmptyMark`（`icon="sleeping"`）: `FileTree` で `hideViewed` が全件隠したときの絵。favicon と同じ枠で、蛇は閉じた目・舌なし、差分の 2 行の場所から緑と赤の Z が昇って消えるループ（Issue #78） |
| `../../web/public/sonar.svg` | サイドバーの `EmptyMark`（`icon="sonar"`）: `CallsTree` に根が無いときの絵。favicon と同じ枠で、蛇は丸目・舌なし、鼻先からソナーの弧が右下へ 4 本広がるループ（Issue #78） |
| `serpiff-icon-{light,dark}.svg` | 背景なしのアイコン。64×64 viewBox |
| `serpiff-badge-{light,dark}.svg` | 角丸カード付きのアイコン |
| `serpiff-avatar-light.png` | GitHub の org（serpiff）のアイコン。1024×1024。`icon.icon` のガラスの絵（蛇と行）を、角まで `#ededed` で塗った正方形に置いたもの（GitHub が角丸に切り抜くため、角丸が二重にならないようにする。絵は `icon.icon` の土台いっぱいの書き出しを等倍で置くので、土台に対する大きさの比率は `icon.icon` のまま）。`generator/glass.mjs` の出力 |
| `../../web/public/pwa-192.png`・`pwa-512.png`・`apple-touch-icon.png` | web の PWA のアイコン（設計書 §90）。192・512 は manifest（512 は `any` と `maskable` の両方）、180 は iOS の `apple-touch-icon`。`serpiff-avatar-light.png` を `sips -z <px> <px> serpiff-avatar-light.png --out <出力>` で縮めたもの（角まで塗った正方形なので、iOS が透明を黒く塗っても、Android が角を切り抜いても崩れない） |
| `../../integrations/claude-code/.claude-plugin/icon.png` | Claude Code の mod のアイコン（`plugin.json` の `icon`、1024×1024）。`serpiff-avatar-light.png` を再エンコードせずそのまま写したもの（Orca の `icon.png` と同じ絵）。公式のプラグインディレクトリのアイコンは、ポータルで最初に保存・申請したときの 1 回だけ決まり、後から変えても変わらない（設計書 §35） |
| `serpiff-wordmark-{light,dark}.svg` | アイコン + `serpiff`。カード付き |
| `serpiff-wordmark-{light,dark}-tight.svg` | 同じ内容を背景透過にし、余白を絵の高さぎりぎりまで詰めたもの。サイトのヘッダーで使用 |
| `serpiff-wordmark-{light,dark}-glass.png` | tight のワードマークを Liquid Glass にした PNG（背景透過）。README ヘッダーで使用。蛇・+ の行・− の行・文字の 4 層を `icon.icon` と同じガラスと影の 1 グループにして書き出したので、文字にも蛇と同じ縁と影が付く。絵（ガラスの部分）の幅は 860px で、影の分の余白（左右 40、上 16、下 72）を含めて 940×285。README では絵が 270px になるよう `width="295"` で置く。ダークは、ライトの書き出しに `icon.json` のダークの色を当てたもの（下の「作り直し方」の 6.）。`generator/glass.mjs` の出力 |
| `serpiff-og.png` | サイトの OGP の画像（`og:image`、設計書 §17「検索と共有」）。1200×630、白地にライトの蛇のマーク（scale 0.5、不透明度 0.06）を 132px のタイルに 2 つずつ千鳥に敷き（並びと位相はサイトの背景と同じ。マークの大きさと不透明度がサイトの 22px・ライト 0.05 と違って 32px・0.06 なのは、1200×630 の絵が縮んで表示されても模様として見えるようにするため）、中央の角丸（rx 28）の `#ededed` のカードに、ライトのガラスのワードマーク（`serpiff-wordmark-light-glass.png`）を絵の幅 760px で置く（カードの余白は絵に対して左右 60px・上下 50px）。文字は入れない。`generator/glass.mjs` が Chrome の headless で書き出す |
| `../../crates/app/icons/` | デスクトップアプリ（Tauri）のアイコン一式。macOS 26 より前と Windows / Linux 向けの 32/128/128@2x/512 の PNG + ico + icns は、`icon.icon` を `ictool` で書き出した 1024×1024 の静止画を、Apple の旧来の格子に合わせて 1024 の中の 824 に縮め（書き出しは角丸の土台がほぼ端いっぱいで余白がないため）、`tauri icon` で生成したもの（`generator/glass.mjs`）。サイトのファビコン（`32x32.png`）と touch icon（`128x128@2x.png`）もこれ。macOS 26 以降向けは下の `icon.icon` |
| `../../crates/app/icons/dev/icon.icns` | 開発版（`make app-dev`）の Dock・⌘Tab・About パネルのアイコン（設計書 §「開発版との同時起動」、Issue #1088）。`icon.icon` を写した一時の `.icon` で、蛇と行を 0.82 倍にして上に寄せ、下の 1/4 ほど（1024 の中の y 770〜1024）を `#1f2328` の帯にして白い「DEV」をパスで抜き（帯と文字は蛇たちとは別のグループ）、`ictool` で書き出して、上の `icons/` と同じく 824 に縮め `tauri icon` にかけた `icon.icns` だけを置く。`crates/app/tauri.dev.conf.json` の `bundle.icon` が指し、tauri-codegen が開発実行のバイナリに埋め込む（`make app-build` の正式版は使わない）。`generator/dev-icon.mjs` の出力 |
| `../../crates/app/icons/icon.icon/` | macOS 26 以降の Liquid Glass のアイコン（Icon Composer の形式）。Tauri が `actool` で `Assets.car` にする。`icon.json` が背景（塗りだけ。ライト `#ededed` / ダーク `#34383d`）と、前景の 1 グループ（ガラス `translucency` 0.5、影 `neutral` 0.5）を定め、`Assets/` の `snake.svg`・`added.svg`・`removed.svg` の 3 層が上から蛇、+ の行、− の行。素材は 1024×1024 の viewBox で、角丸・背景は描かず（システムが付ける）、badge と同じ比率で置く。ダークの色は `icon.json` の `fill-specializations` にある。`generator/export.mjs` の出力 |
| `../../integrations/chrome/icons/` | Chrome 拡張のアイコン（設計書 §37）。`chrome://extensions` に出る `128.png`・`48.png` は、インストール済みのアプリ（`/Applications/serpiff.app`）の Liquid Glass のアイコンを macOS から 1024×1024 で書き出し（ライトの外観。`generator/app-icon.swift`）、Chrome の headless で縮めたもの。macOS のアイコンは本体が全体の約 8 割なので、128 は 120px の絵を 4px ずらして（本体 ≈96px と透明な余白 ≈16px。Chrome Web Store のガイドライン）、48 は 45px の絵を 1.5px ずらして置く。ガラスはシステムが描くので `icon.icon` からは作れず、出来上がりはインストールしてあるアプリの版に依存する（`generator/chrome-icons.mjs`、下の「作り直し方」の 8.）。ツールバーの `16.png`・`32.png` は、Liquid Glass にする前のアプリのアイコン（`crates/app/icons/icon.png`、#924 より前の平らなバッジ）を `sips -z` で縮めたもの（#728。16px ではガラスの縁と影が潰れて蛇の形が読めなくなるため平らなまま）。作るスクリプトは無い |
| `../../integrations/orca/media/` | Orca のプラグインのページ（orca.dev）の画像。`orca-plugin.json` の `icon`・`cover`・`screenshots` が指し、カタログの CI が版のファイルから取り出す（設計書 §107）。`icon.png` は 256×256 で、`serpiff-avatar-light.png` を `sips -z 256 256` で縮めたもの（GitHub の org のアイコンと同じ絵）。`cover.png` は 1600×1000 で、白地に蛇のマーク（scale 0.667、不透明度 0.06）を 176px のタイルに 2 つずつ千鳥に敷き（`serpiff-og.png` と同じ模様の 1.333 倍）、左に `#ededed` の角丸のカードとライトのガラスのワードマーク（絵の幅 420px）、その下に追加の行に見立てた薄緑 `#dafbe1` の帯の「+ GitHub review in Orca」（`+` は緑 `#1a7f37`、文字は `#1f2328`。JetBrains Mono の Medium 30px で、`+` だけ SemiBold）、右に `docs/images/peek-light.gif` の 113 コマ目（0 始まりで 112。Greet → titleCase → splitWords の 3 段のピーク）を幅 880px・角丸 14・影・枠 `#d1d9e0` で置く。文字はフォントに頼らず opentype.js でパスにしてある。`screenshot-*.png` の 6 枚は 1600×1000 で、同じ背景の中央に README の画像（`docs/images/*-light.*`）を、影と枠の付いた角丸のカードとして最大 1.15 倍で置く（元と、見せる範囲: `viewed` = `viewed-light.gif` の 37 コマ目の上 362px、`indent` = `indent-light.png`、`since-viewed` = `since-viewed-light.gif` の 16 コマ目、`markdown` = `markdown-light.gif` の 104 コマ目の上 345px、`storybook` = `storybook-light.png`、`suggestions` = `suggestions-light.png`）。GIF のコマは `generator/gif-frame.swift` で取り出し、書き出しは Chrome の headless。`generator/orca-media.mjs` の出力 |

色はアプリの CSS 変数に合わせてある。蛇と文字はライト `#1f2328` / ダーク `#e6edf3`、
行は `--removed` / `--added`、カードの背景はライト `#ededed` / ダーク `#34383d`。

ワードマークの文字は JetBrains Mono SemiBold（SIL Open Font License 1.1、
`JetBrainsMono-OFL.txt`）をパスに変換してあり、フォントの有無に関係なく同じ形で表示される。
Orca のプラグインのカバーの文字（Medium と、`+` の SemiBold）も同じくパスにしてある。

## リアクションのアニメーション

レビューの操作（Approve / Comment / Change Request）に合わせて出す、蛇のアニメーション。
体は favicon の S そのままで、それぞれ SVG 1 枚（SMIL）。まだアプリには組み込んでいない。

| ファイル | 内容 |
| --- | --- |
| `reactions/approve.svg` | 笑った目、舌をチロチロ出し、頭の右上に差分の線を積んだ帽子が浮く |
| `reactions/approve-confetti.svg` | 同じものに紙吹雪を含めた版。画面側で紙吹雪を出す場合は上を使う |
| `reactions/comment.svg` | 丸目。吹き出しの中に差分の 2 行（−、+）が書かれていく |
| `reactions/change-request.svg` | 半分閉じた目。吹き出しの中は赤い − の線だけで、書き終えると首を横に振る |

色は favicon と同じくアプリの CSS 変数を拾う（`--text` / `--removed` / `--added`）。目は favicon と同じく本当の穴で、
吹き出しの中も透けるので背景を選ばない。紙吹雪は蛇の手前に描いてあり、穴や吹き出しの中を通っても透けて見えない。
`<img>` で読むと CSS 変数が効かず、favicon と同じライト / ダークの既定色になる。

`prefers-reduced-motion: reduce` のためのアニメーション無しの版も、`approve-confetti` / `comment` / `change-request`
の 3 種について `web/public/reactions/<名前>-still.svg` にだけ書き出す（`reactions/` には置かない）。SMIL を一切含まず、
帽子は傾いたまま（揺れの中央）で、吹き出しの線は書き終えた状態、紙吹雪は画面に散らばった状態になる。

4 枚と上の表の `all-viewed.svg` / `sleeping.svg` / `sonar.svg` は `generator/reactions.py` が favicon
から生成する。形や動きを変えるときはスクリプトを直して `python3 docs/logo/generator/reactions.py` で書き出す。

## 作り直し方

すべて `generator/` のスクリプトから生成していて、手で描いたファイルはない（Chrome 拡張の 16 / 32 は上の表のとおり当時のアプリのアイコンを縮めたもの）。

1. `python3 docs/logo/generator/logo_geometry.py` — 蛇の輪郭・目・差分の線を計算して `logo-geometry.json` に書く。
   形を変えるときはこのスクリプト冒頭の数値（円の半径、胴の太さ、頭と尾の長さなど）を直す。
2. `cd docs/logo/generator && npm install` — 文字のアウトライン化に使う opentype.js を入れる。
3. [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono/releases)（2.304 で作成）の
   `fonts/ttf/JetBrainsMono-SemiBold.ttf` を `docs/logo/generator/fonts/` に置く
   （別の場所なら環境変数 `JETBRAINS_MONO_SEMIBOLD` にパスを入れる）。フォントが要るのは wordmark だけで、
   favicon・icon・badge・`icon.icon` はフォントが無くても書き出される（無いと wordmark（tight を含む 4 枚）は書かずに
   エラーを出して終了コード 1 になる）。Orca のプラグインの画像（9.）は、同じ場所の `JetBrainsMono-Medium.ttf`
   （別の場所なら環境変数 `JETBRAINS_MONO_MEDIUM`）も使う。
4. `node docs/logo/generator/export.mjs` — favicon と `docs/logo/` の SVG 8 枚（icon・badge・wordmark・tight が各 2 枚）、`crates/app/icons/icon.icon/`（Liquid Glass のアイコン）を書き出す。
5. `python3 docs/logo/generator/reactions.py` — favicon からリアクションの 4 枚と `all-viewed.svg` /
   `sleeping.svg` / `sonar.svg`、および `web/public/reactions/*-still.svg` を書き出す。
6. `node docs/logo/generator/glass.mjs` — `icon.icon` と tight のワードマーク（ライト）から、Liquid Glass の PNG を書き出す:
   `crates/app/icons/` の古い形式の一式、`serpiff-avatar-light.png`、`serpiff-wordmark-{light,dark}-glass.png`、`serpiff-og.png`。
   macOS で、Xcode（Icon Composer の CLI の `/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool`。
   別の場所なら環境変数 `ICTOOL`。`/usr/bin/ictool` は別物）、`swiftc`（Xcode に入っている。`xcrun --find swiftc` で探す）、Google Chrome（別の場所なら環境変数 `CHROME`）、
   `web/node_modules`（`tauri icon`。`cd web && npm ci`）が要る。`icon.icon` か tight のワードマークを変えたら書き出し直す。検査はこのずれを見ない。
   - `ictool` の書き出しには必ず角丸の土台が付き（`icon.json` の `fill` を外しても白の土台になる）、ダークの書き出し
     （`Dark` / `TintedDark` / `ClearDark`）は土台の色の指定を無視して黒に近い土台にする。そこで透過の絵は、同じ層を黒の土台と
     白の土台で書き出し、層を空にした同じ 2 枚（土台だけ）と比べて不透明度を求める（`generator/glass.swift` の `matte`。
     書き出しは土台 × (1 − 不透明度) + 絵、として解く。灰色の土台の書き出しと突き合わせて、ずれは平均 0.5/255 未満）
   - ダークのワードマークは、ライトの書き出し（`Default`）で層に `icon.json` のダークの色を当てたもの。土台を変えられない
     ダークの書き出しでは透過にできないため。蛇の見た目は `Dark` の書き出しとほぼ同じになる
   - `ictool` の版で見た目が変わらないよう `--design-generation 27` を指定する（macOS 27 の既定と同じ）
   - `icon.icns` だけは `tauri icon` が中の並びを毎回変えるため、同じ入力でも byte 単位では揃わない（中の画像は同じ）
7. `make dev-icon`（`node docs/logo/generator/dev-icon.mjs`）— 開発版の Dock のアイコン `crates/app/icons/dev/icon.icns` を書き出す。`glass.mjs` とは別にしてあるのは、
   走らせるたびに他の生成物が書き直されて差分が出るのを避けるため。macOS で、Xcode の `ictool`（別の場所なら環境変数 `ICTOOL`）、`swiftc`、
   `web/node_modules`（`tauri icon`。`cd web && npm ci`）が要り、Chrome は要らない。`icon.icon` を変えたら書き出し直す（開発版もロゴに合わせて変わる）。
   環境変数 `DEV_ICON_PNG` にパスを入れると、書き出した 1024×1024 の PNG をそこにも写す（見た目の確認用）。`icon.icns` が byte 単位で揃わないのは 6. と同じ。検査はこのずれを見ない。
8. `make chrome-icons`（`node docs/logo/generator/chrome-icons.mjs`）— インストール済みのアプリのアイコンから、Chrome 拡張の
   `integrations/chrome/icons/128.png`・`48.png` を書き出す。macOS で、`swiftc`（Xcode）と Google Chrome（別の場所なら環境変数 `CHROME`）が要る。
   アプリは `/Applications/serpiff.app`（別の場所なら `SERPIFF_APP=`）。出来上がりはそのアプリの版の `icon.icon` と macOS の描き方で決まるので、
   `icon.icon` を変えたら、それを入れたアプリをインストールし、Finder で新しいアイコンに変わったのを見てから書き出し直し（古いアイコンがキャッシュから
   返ることがある）、`manifest.json` の `version` を上げる。システム設定の「アイコンとウィジェットのスタイル」は既定のまま実行する（ほかのスタイルで
   描かれるかは確かめていない）。検査はこのずれを見ない。
9. `make orca-media`（`node docs/logo/generator/orca-media.mjs`）— Orca のプラグインのページの画像 8 枚（`integrations/orca/media/`）を書き出す。
   macOS で、`swiftc`（Xcode）、Google Chrome（別の場所なら環境変数 `CHROME`）、`cd docs/logo/generator && npm install`、3. の
   `JetBrainsMono-Medium.ttf` と `JetBrainsMono-SemiBold.ttf` が要る（フォントが無いとエラーを出して終了コード 1 になる）。
   元の画像（`docs/images/*-light.*`、`serpiff-avatar-light.png`、`serpiff-wordmark-light-glass.png`）を変えたら書き出し直す。
   orca.dev のページの画像は版のファイルから取られるので、書き出し直しても、プラグインの版を上げて公開しないとページには出ない。
   検査はこのずれを見ない。

`serpiff-avatar-light.png` を作り直したら、Claude Code の mod のアイコン（`integrations/claude-code/.claude-plugin/icon.png`）も `cp` で写し直す（生成スクリプトは無い）。

`node_modules/` と `fonts/` はコミットしない（`generator/.gitignore`）。同じ入力なら出力は byte 単位で同じになる（`icon.icns` を除く。8. は同じアプリ・同じ macOS・同じ Chrome、9. は同じ macOS・同じ Chrome で確かめた）。
