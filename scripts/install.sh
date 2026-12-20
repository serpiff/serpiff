#!/bin/sh
# serpiff を Mac に入れる（docs/design.md §17「テスター配布」）。
#
# 使い方（`gh` を入れ、`gh auth login` を済ませていること）:
#   gh release download -R serpiff/serpiff -p install.sh -O - | sh
#
# やること: 最新のリリースの dmg を gh で落とし、asset の digest と照合して、
# /Applications/serpiff.app に入れる（再実行で更新）。serp コマンドを
# ~/.local/bin/serp に置く。sudo は使わず、シェルの設定ファイルも書き換えない。
#
# 試すための差し替え: SERPIFF_INSTALL_DMG=<手元の dmg> があれば、gh の検査・
# ダウンロード・照合を飛ばして、その dmg を入れる。
#
# 本体は main 関数に包み、最後の行で呼ぶ。通信が途中で切れても、途中までの行が
# 実行されないようにするため。
set -eu

REPO=serpiff/serpiff
APP_DIR=/Applications
APP="$APP_DIR/serpiff.app"
# 実行ファイルは serpiff（design.md §17「実行ファイルの名前」）。pgrep -f はパターンを位置を固定せずに探す（部分一致）ので、
# 古い版の serpiff-app にも当たる。
APP_BIN="$APP/Contents/MacOS/serpiff"

# cleanup が見る状態。trap から呼ばれるのでグローバルに置く（POSIX の sh に local は無い）。
tmp=
mnt=
mounted=0
work=
keep_work=0
stage=
backup=
tag=
APP_MGMT_HINT="macOS に拒まれた（Operation not permitted）なら、システム設定 → プライバシーとセキュリティ → アプリ管理 で、使っているターミナルを許可してから再実行してください。"

say() { printf '%s\n' "$*"; }
warn() { printf '%s\n' "$*" >&2; }
die() { warn "エラー: $*"; exit 1; }

cleanup() {
  # 入れ替えの途中で止まり、serpiff.app が退避されたままなら戻す。
  if [ -n "$backup" ] && [ -e "$backup" ] && [ ! -e "$APP" ]; then
    if ! mv "$backup" "$APP" 2>/dev/null; then
      keep_work=1
      warn "古い serpiff.app を戻せませんでした: $backup を $APP に移してください"
    fi
  fi
  if [ "$mounted" = 1 ]; then
    hdiutil detach "$mnt" -quiet >/dev/null 2>&1 || hdiutil detach "$mnt" -force -quiet >/dev/null 2>&1 || true
    mounted=0
  fi
  if [ -n "$work" ] && [ "$keep_work" != 1 ]; then
    rm -rf "$work" 2>/dev/null || true
    if [ -e "$work" ]; then
      warn "$work が残りました。消してください。"
    fi
  fi
  if [ -n "$tmp" ]; then
    rm -rf "$tmp" 2>/dev/null || true
  fi
}

check_gh() {
  command -v gh >/dev/null 2>&1 ||
    die "gh（GitHub CLI）が見つかりません。https://cli.github.com/ から入れて、'gh auth login' を実行してから、もう一度実行してください。"
  gh auth status --hostname github.com >/dev/null 2>&1 ||
    die "gh が GitHub にログインしていません。'gh auth login' を実行してから、もう一度実行してください。"
  gh repo view "$REPO" --json name -q .name >/dev/null 2>&1 ||
    die "$REPO を読めません。ネットワークの接続と GitHub の状態を確かめてください。続けて、ログインが期限切れになっていないかを確かめ（切れていれば 'gh auth login' をやり直してください）、もう一度実行してください。"
}

# $dmg（dmg のパス）を決める。ダウンロードと照合はここで行う。
fetch_dmg() {
  if [ -n "${SERPIFF_INSTALL_DMG:-}" ]; then
    [ -f "$SERPIFF_INSTALL_DMG" ] || die "SERPIFF_INSTALL_DMG のファイルがありません: $SERPIFF_INSTALL_DMG"
    dmg=$SERPIFF_INSTALL_DMG
    say "手元の dmg を使います: $dmg"
    return
  fi

  check_gh

  # 1 行目が tag、残りの各行が「dmg 名 digest」。jq は利用者の環境に無いことがあるので gh の --jq を使う。
  info=$(gh release view -R "$REPO" --json tagName,assets \
    -q '.tagName, (.assets[] | select(.name | test("^serpiff_.*_aarch64[.]dmg$")) | .name + " " + (.digest // ""))') ||
    die "最新のリリースを取得できませんでした。公開されたリリースがあるか、ネットワークに接続できているかを確かめてください。"
  tag=$(printf '%s\n' "$info" | sed -n 1p)
  lines=$(printf '%s\n' "$info" | sed 1d)
  [ -n "$tag" ] || die "最新のリリースの tag を取得できませんでした。"
  [ -n "$lines" ] || die "リリース $tag に serpiff_*_aarch64.dmg がありません。"
  case $lines in
    *'
'*) die "リリース $tag に dmg が複数あります。" ;;
  esac
  dmg_name=${lines%% *}
  digest=${lines#* }
  case $digest in
    sha256:?*) ;;
    *)
      hint=
      [ -n "$digest" ] || hint=" gh が古い可能性があります。gh を更新してから再実行してください（gh --version）。"
      die "リリース $tag の $dmg_name に sha256 の digest がありません（受け取った値: '$digest'）。$hint"
      ;;
  esac
  expected=${digest#sha256:}

  say "$tag の $dmg_name をダウンロードしています..."
  gh release download -R "$REPO" "$tag" -p "$dmg_name" -D "$tmp" ||
    die "ダウンロードに失敗しました。"
  dmg="$tmp/$dmg_name"
  [ -f "$dmg" ] || die "ダウンロードした $dmg_name が見つかりません。"

  actual=$(shasum -a 256 "$dmg" | awk '{print $1}')
  [ "$actual" = "$expected" ] ||
    die "チェックサムが一致しません（期待 $expected、実際 $actual）。ダウンロードが壊れています。もう一度実行してください。"
  say "チェックサムを確認しました。"
}

install_app() {
  src="$mnt/serpiff.app"
  [ -d "$src" ] || die "dmg の中に serpiff.app がありません。"

  ditto "$src" "$stage" || die "$APP_DIR への書き込みに失敗しました。"

  if [ -e "$APP" ]; then
    # 古いものを退避してから新しいものを置く。途中で失敗しても serpiff.app が消えたままにならない。
    mv "$APP" "$backup" || die "既存の serpiff.app を退避できませんでした。$APP_MGMT_HINT"
  fi
  # 同時に 2 つ走らせたとき、既にある serpiff.app の中へ移らないようにする。
  if [ -e "$APP" ]; then
    die "$APP が別のところで作られました。インストールが同時に走っていないか確かめてください。"
  fi
  if ! mv "$stage" "$APP"; then
    die "serpiff.app を置けませんでした。"
  fi
  if [ -e "$backup" ]; then
    rm -rf "$backup" 2>/dev/null || warn "古い版の削除に失敗しました（無害です）。$APP_MGMT_HINT"
  fi
}

setup_serp() {
  bindir="$HOME/.local/bin"
  link="$bindir/serp"
  target="$APP/Contents/MacOS/serp"

  if [ -L "$link" ]; then
    ln -sfn "$target" "$link" || warn "serp のリンクを更新できませんでした: $link"
  elif [ -e "$link" ]; then
    warn "$link はリンクでないファイルなので、上書きしませんでした。serp コマンドを使うには、このファイルを移すか消してから、もう一度実行してください。"
    return
  else
    mkdir -p "$bindir" && ln -sfn "$target" "$link" || {
      warn "serp のリンクを作れませんでした: $link"
      return
    }
  fi
  say "serp コマンドを置きました: $link"

  case ":$PATH:" in
    *":$bindir:"*) ;;
    *)
      say ""
      say "$bindir が PATH にありません。使っているシェルに合わせて、次のいずれかを設定してください（設定ファイルは書き換えていません）。"
      say "  zsh : ~/.zshrc に  export PATH=\"\$HOME/.local/bin:\$PATH\"  を足す"
      say "  bash: ~/.bash_profile（または ~/.bashrc）に  export PATH=\"\$HOME/.local/bin:\$PATH\"  を足す"
      say "  fish: 次を一度実行する  fish_add_path ~/.local/bin"
      say "設定したら、新しいターミナルを開いてください。"
      ;;
  esac
}

main() {
  [ "$(uname -s)" = Darwin ] || die "macOS 専用です。"
  [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ] ||
    die "Apple Silicon の Mac だけに対応しています（Intel の Mac には対応していません）。"

  # 動いていれば止める（終了はしない）。
  if pgrep -f "$APP_BIN" >/dev/null 2>&1; then
    die "serpiff が起動しています。終了してから、もう一度実行してください。"
  fi

  [ -d "$APP_DIR" ] && [ -w "$APP_DIR" ] ||
    die "$APP_DIR に書き込めません。管理者のアカウントで実行してください（sudo は使いません）。"
  if [ -e "$APP" ] && [ ! -w "$APP" ]; then
    die "既存の $APP を書き換えられません（所有者が別のユーザーかもしれません）。$APP を消してから、もう一度実行してください。"
  fi

  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  work=$(mktemp -d "$APP_DIR/.serpiff-install.XXXXXX") || die "$APP_DIR に一時ディレクトリを作れませんでした。"
  stage="$work/new"
  backup="$work/old"
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/serpiff-install.XXXXXX") || die "一時ディレクトリを作れませんでした。"
  mnt="$tmp/mnt"
  mkdir "$mnt"

  fetch_dmg

  # 新しい macOS では hdiutil attach の非推奨の警告が stderr に出るので、失敗したときだけ見せる。
  mounted=1
  out=$(hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$mnt" "$dmg" 2>&1) ||
    die "dmg をマウントできませんでした。$out"

  install_app

  hdiutil detach "$mnt" -quiet >/dev/null 2>&1 || hdiutil detach "$mnt" -force -quiet >/dev/null 2>&1 || true
  mounted=0

  # 表示する版は、実際に入れたものの Info.plist を正とする。
  version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist" 2>/dev/null) || version=不明

  setup_serp

  say ""
  say "serpiff $version を $APP_DIR に入れました。"
  say "次のコマンドで起動してください:"
  say "  open -a serpiff"
}

main "$@"
