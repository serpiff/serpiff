# 開発

Rust 製の axum サーバー + ブラウザ UI（React）で動き、デスクトップアプリは Tauri で包む。
コードが前提にしている決めごとは設計書にまとめてあるが、設計書（`design.md`）と GitHub API の調査（`github-api.md`）は
非公開で、このリポジトリには無い。コード中の §N は、その設計書の節の番号。コード中の Issue 番号（`#123` など）も、非公開の開発用のリポジトリのもので、
このリポジトリ（serpiff/serpiff）の Issue とは別。

## 必要なもの

- Rust（stable。edition 2024 が必要なので比較的新しいツールチェインを推奨）
- Node.js + npm（pnpm は未導入）
- git（CLI。serpiff はサブプロセスとして呼ぶ）
- `gh`（GitHub CLI）— PR セッションを使う場合に必要。認証の詳細は [usage.md](usage.md) 参照

## 開発時の動かし方

サーバーとフロントを別々に立てる（フロントは Vite dev server、`/api` を `http://localhost:3939`
にプロキシする）。

```sh
# ターミナル1: API サーバー
cargo run -- serve

# ターミナル2: フロント（http://localhost:5173 で開く）
cd web && npm install && npm run dev
```

`make` だけ実行するとショートカット一覧が出る（`make srv` / `make web-dev` / `make app-dev` /
`make app-dev-config` / `make app-build` / `make check`）。

`make app-dev` の開発版は、インストールした正式版と同時に起動できる（identifier は `com.serpiff.dev`）。
データは `~/.local/share/serpiff-dev` に分かれ、空から始まる。正式版の設定を使うなら `make app-dev-config`
で `config.toml` を写す（すでにあるときは上書きしない）。写した後、その `config.toml` にデータの場所を指すキー（`worktree_root`、
`develop_worktree_root`、`lfs_cache_dir`）があれば、開発版の側から消す（残すと正式版と同じ場所を使う）。`SERPIFF_HOME` を指定すればそちらが優先。
詳しくは設計書 §17「開発版との同時起動」。

```sh
make app-dev-config
```

## リリースビルド

フロントをビルドしてから Rust バイナリをビルドすると、`web/dist` が `rust-embed` で
単一バイナリに同梱される。

```sh
cd web && npm run build && cd ..
cargo build --release
```

```sh
./target/release/serpiffd serve --open   # ブラウザを自動で開く
```

### アプリ（Tauri）

`make app-build` でデスクトップアプリを作る（手元の確認用）。**配布する `.dmg` は、公開先の serpiff/serpiff の
`.github/workflows/release.yml`（GitHub Actions）で作る**。ビルドした OS の配布物ができる（`bundle.targets`
は `crates/app/tauri.macos.conf.json`（`app` / `dmg`）と `tauri.windows.conf.json`（`nsis`）が OS ごとに決める）。
クロスコンパイルはしない。開発は macOS で行う。Windows は試験的な扱いで、`build-windows`（`release.yml`）が版ごとに
setup.exe を作り、`sign` がアップデーターの署名（`.sig`）を付けるので、自動の更新も届く（design.md §109）。
public の CI（`ci.yml`）にも非必須の `windows` ジョブが
あるが（`cargo clippy` と `cargo test`）、必須にはまだ上げていない。`build-windows` が失敗・欠けた版は Windows の分を
欠く。下書きのうちなら、手元の Windows の機械でビルドして手でリリースに追加できる（公開した後は足せないので次の版で。
`.claude/docs/release.md`「Windows 版を上げる（任意）」。この版は自動の更新が届かない）。手元の Windows で `make check` が通ることは求めない。

| OS | 必要なもの | 出力 |
|---|---|---|
| macOS | Xcode Command Line Tools（`xcode-select --install`）、rustup、Node | `target/release/bundle/macos/serpiff.app`、`target/release/bundle/dmg/serpiff_<版>_<arch>.dmg` |
| Windows | rustup（MSVC）、Node（実機で試すときだけ） | `target/release/bundle/nsis/serpiff_<版>_x64-setup.exe` |

CLI の `serp`（`crates/cli`）も同梱される（`serpiff.app/Contents/MacOS/serp`。Windows は実行ファイルの隣の `serp.exe`）。
`make app-build` が `serp` をリリースビルドして `crates/app/binaries/serp-<triple>`（git 管理外）に置き、
`crates/app/tauri.bundle.conf.json` の `externalBin` を重ねて `tauri build` する。`tauri.conf.json` に `externalBin` を
書かないのは、`cargo build -p serpiff-app` / `npm run app:dev` / `cargo clippy` でファイルが無くても通すため。

`.app` の実行ファイルは `serpiff`、サーバーの CLI は `serpiffd`（`target/<profile>/` にこの 2 つが並ぶ。設計書 §17「実行ファイルの名前」）。

**Apple の公証を受けていない**ので、初回起動は macOS に止められる。Windows はコードの署名をしていないので SmartScreen が出る。抜け方は [usage.md](usage.md) 参照。

## 関連ドキュメント

ロゴは [logo/README.md](logo/README.md)。README のデモ動画の作り直し方は
[images/recorder/README.md](images/recorder/README.md)。
