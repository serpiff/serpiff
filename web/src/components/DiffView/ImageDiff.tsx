import { useCallback, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

import { blobUrl } from '../../api/client';
import type { BlobSide, ImageInfo, SessionId } from '../../api/types';
import { useT } from '../../i18n';
import { formatBytes } from '../../lib/bytes';
import { diffScopeOf, isSnapshotScope, useDiffSource } from '../../lib/diffSource';
import { retrySnapshotImage } from '../../lib/snapshotImageRetry';
import { useAppStore } from '../../store';
import { isSingleSidedImage } from '../../lib/imageBlobPaths';
import {
  clampPercent,
  type ImageDims,
  maxStageSize,
  nextSwipePercent,
  normalizeImageDims,
  stageFailureNote,
  stageLayerPercent,
} from '../../lib/imageStage';
import { SegmentedControl } from '../SegmentedControl/SegmentedControl';
import styles from './ImageDiff.module.css';

/** The three image-diff modes the segmented control below switches between
 * (#108) — GitHub's own names. Review fix u1: PER-FILE local state now
 * (`ImageDiff`'s own `useState`), not an app-wide store field — see that
 * component's own doc for why. */
type ImageDiffMode = 'twoUp' | 'swipe' | 'onion';

interface Props {
  sessionId: SessionId;
  /** Path on the base side, or `null` when this side has no file at all
   * (an added entry, or — review fix n2 — a renamed/modified entry whose
   * base blob isn't actually an image, e.g. `a.txt` → `a.png`). For a
   * RENAMED file with a base-side image this is `entry.kind.from` — the
   * base blob lives at the OLD path server-side, not `entry.path`
   * (`imageBlobPaths`, which `FileDiffSection.tsx`'s call site uses to
   * derive both this and `headPath`, has the full masking rule). */
  basePath: string | null;
  /** Path on the head side, or `null` when this side has no file (a
   * deleted entry, or the head-side counterpart of the n2 case above). */
  headPath: string | null;
  /** Already known not to be `too_large` — `FileDiffSection.tsx` shows its
   * own status line for that case instead of mounting this component at
   * all. */
  image: ImageInfo;
  /** `FileDiff.head_sha`, threaded through to every `blobUrl` call as its
   * `v` — see that function's own doc on why (cache-busting across a
   * Refresh that moves head at the same path). */
  headSha: string | null;
  /** docs/design.md §2 "画像" LFS section: an opaque counter
   * (the store's per-path `lfsRetry`, kept there so it survives a remount)
   * that `retryLfs` bumps on every "Retry" click
   * (`CommentsTail`-adjacent `lfsNote`'s own button — see that component's
   * doc) — folded into `blobUrl`'s own `v` alongside `headSha` (below) so a
   * retry forces a genuinely fresh request (a new URL, not just a
   * `revalidate` the browser might still serve from its own HTTP cache)
   * without waiting for `headSha` itself to change. `undefined`/`0` behaves
   * exactly like no retry has happened yet — `v` is `headSha` alone, same
   * as before this prop existed. */
  retryToken?: number;
  /** docs/design.md §2 "画像" LFS section: called once a rendered side's
   * `<img>` fails to load — `FileDiffSection.tsx`'s `FileDiffBody` passes
   * this only when `image.lfs` is set (never for an ordinary image, whose
   * own "Failed to load image" per-`Frame`/`StageLayer` note is the whole
   * story). This ISN'T a confirmation that the object is actually
   * unavailable (review m2) — an `<img>`'s `onerror` carries no HTTP
   * status/body, so a transient network hiccup looks identical to a real
   * 404/413/502 from here; `onLfsUnavailable` fires for ANY load failure,
   * and the caller offers a Retry rather than treating this as final. In
   * response, `FileDiffBody` swaps this component out for the pointer
   * blobs' own text diff (`lib/imageDiffMode.ts`'s `'lfs_fallback'`). When the
   * diff has no `head_sha` the caller passes nothing (there is no key to
   * record the failure under; the server always sends one, so this does not
   * happen in practice). Once
   * that happens this component unmounts, so the per-side "Failed to load
   * image" note never lingers alongside the fallback. */
  onLfsUnavailable?: () => void;
}

/**
 * The image-diff body `FileDiffSection.tsx` swaps in for `Binary file`/the
 * raw text diff once a file's `FileDiff.image` says it's picturable (#108,
 * "差分で画像ファイルを画像として表示する") — GitHub's own three modes: 2-up
 * (side by side, with dimensions/bytes under each), Swipe (drag a divider
 * across one overlaid image), and Onion skin (cross-fade via opacity).
 *
 * Picked by a PER-FILE segmented control (review fix u1: plain
 * `useState<ImageDiffMode>('twoUp')`, local to this component instance —
 * NOT an app-wide store field the way it started out as). Every file now
 * always opens at 2-up, and switching modes on one file never affects any
 * other, currently-mounted or later-opened one — the earlier app-wide
 * `store.ts` `imageMode` made every file open in whatever mode was last
 * picked ANYWHERE, which read as "stuck" the moment a reader picked Swipe
 * once and then opened an unrelated image expecting to see it side by
 * side again. This component remounting (a different file's `FileDiff` —
 * `FileDiffSection.tsx` never reuses one `ImageDiff` instance across
 * files) is exactly what resets `mode` back to `'twoUp'`; nothing needs to
 * do so explicitly.
 *
 * An added/deleted file (only one of `basePath`/`headPath` given —
 * `isSingleSidedImage`, `lib/imageBlobPaths.ts`) always shows a single
 * frame instead, with no mode control at all — there's nothing on the
 * other side to compare against, same as GitHub's own add/delete image
 * diffs.
 */
export function ImageDiff({ sessionId, basePath, headPath, image, headSha, retryToken, onLfsUnavailable }: Props) {
  const t = useT();
  const [mode, setMode] = useState<ImageDiffMode>('twoUp');
  // docs/design.md §28: a commit's diff reads its blobs from the commit routes.
  const commit = diffScopeOf(useDiffSource());
  // A snapshot's images read their URL again once the screen has taken the snapshot again for a failed one (§69).
  const retaken = useAppStore((s) => s.snapshotRetake.done);
  const v = [headSha, retryToken ? String(retryToken) : null, isSnapshotScope(commit) && retaken > 0 ? `r${retaken}` : null].filter((part) => part !== null).join(':') || undefined;
  // Only ever passed on for an LFS image (`imageDiffMode.ts`'s own doc on
  // `onLfsUnavailable`'s prop) — an ordinary image's own per-frame "Failed
  // to load image" note is the whole story, nothing to report up.
  const onFail = image.lfs ? onLfsUnavailable : undefined;

  if (isSingleSidedImage(basePath, headPath)) {
    const side: BlobSide = basePath === null ? 'head' : 'base';
    const path = side === 'head' ? headPath : basePath;
    const bytes = side === 'head' ? image.head_bytes : image.base_bytes;
    // Defensive only — `isSingleSidedImage` guarantees exactly one of
    // `basePath`/`headPath` is null, so this side's own `path` never
    // actually is; this never really renders.
    if (path === null) return null;
    const url = blobUrl(sessionId, side, path, v, commit);
    return (
      <div className={styles.body}>
        <Frame
          key={url}
          url={url}
          bytes={bytes}
          tone={side}
          alt={side === 'head' ? t('diff.image.added') : t('diff.image.deleted')}
          onFail={onFail}
        />
      </div>
    );
  }

  // Repeats the same null check `isSingleSidedImage` above already made,
  // purely so TypeScript narrows `basePath`/`headPath` to `string` below —
  // it can't see through a plain boolean-returning predicate. Never
  // actually taken.
  if (basePath === null || headPath === null) return null;

  const baseUrl = blobUrl(sessionId, 'base', basePath, v, commit);
  const headUrl = blobUrl(sessionId, 'head', headPath, v, commit);

  return (
    <div className={styles.body}>
      <SegmentedControl
        aria-label={t('diff.image.modeGroup')}
        options={[
          { value: 'twoUp', label: t('diff.image.twoUp') },
          { value: 'swipe', label: t('diff.image.swipe') },
          { value: 'onion', label: t('diff.image.onion') },
        ]}
        value={mode}
        onChange={setMode}
      />
      {mode === 'twoUp' && (
        <div className={styles.twoUp}>
          <Frame key={baseUrl} url={baseUrl} bytes={image.base_bytes} tone="base" caption={t('diff.image.before')} alt={t('diff.image.before')} onFail={onFail} />
          <Frame key={headUrl} url={headUrl} bytes={image.head_bytes} tone="head" caption={t('diff.image.after')} alt={t('diff.image.after')} onFail={onFail} />
        </div>
      )}
      {/* Keyed by BOTH urls together (review fix n1): a `src` change on
          either side — e.g. `v` bumping on Refresh — must reset every bit
          of this whole view's own state (`percent`/`opacity`, and each
          side's `dims`/`failed`, all local to `SwipeView`/`OnionView`/
          `StageLayer`), not just whichever one side's own sub-component
          happens to be keyed by its own url — a full remount is the
          simplest way to guarantee that. */}
      {mode === 'swipe' && (
        <SwipeView key={`${baseUrl}::${headUrl}`} baseUrl={baseUrl} headUrl={headUrl} onFail={onFail} />
      )}
      {mode === 'onion' && (
        <OnionView key={`${baseUrl}::${headUrl}`} baseUrl={baseUrl} headUrl={headUrl} onFail={onFail} />
      )}
    </div>
  );
}

/**
 * One side's framed, checkerboard-backed image, plus (2-up only, via
 * `caption`) its "Before"/"After" label and a `W: … · H: … · size` meta
 * line. Width/height come from the loaded `<img>`'s own
 * `naturalWidth`/`naturalHeight` (`ImageInfo` only ever carries byte
 * sizes) — `null` until `onLoad` fires, so the meta line simply omits them
 * until then rather than showing a placeholder that would just get
 * replaced a moment later.
 *
 * Once loaded, the `<img>`'s `width` is also pinned inline (#487, see the
 * comment on it), and W / H are left out when either is 0.
 *
 * Takes the already-built `url` (not `sessionId`/`side`/`path`/`v`)
 * specifically so every call site can also use that SAME string as this
 * component's own `key` (review fix n1): `dims`/`failed` are local
 * `useState`, which would otherwise survive a `url` change (e.g. `v`
 * bumping on a Refresh that moves head at the same path) unchanged — a
 * previously-failed load would stay stuck showing "Failed to load image"
 * forever, since the `<img>` element itself would never even be re-added
 * to attempt the new URL. Keying by `url` instead forces a full remount,
 * resetting both back to their initial values and giving the new URL a
 * fresh `<img>` to load into.
 */
function Frame({
  url,
  bytes,
  tone,
  caption,
  alt,
  onFail,
}: {
  url: string;
  bytes: number | null;
  tone: 'base' | 'head';
  caption?: string;
  alt: string;
  /** docs/design.md §2 "画像" LFS section — see `ImageDiff`'s own
   * `Props.onLfsUnavailable` doc. Called alongside `setFailed(true)`
   * whenever this frame's own `<img>` fails to load; `undefined` for an
   * ordinary (non-LFS) image, where this frame's own "Failed to load
   * image" note is the whole story. */
  onFail?: () => void;
}) {
  const t = useT();
  const [dims, setDims] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);

  const metaParts: string[] = [];
  // Raw natural size, omitted when either side is 0 (a sizeless SVG): the
  // normalized fallback used for `width` below is not the image's real size.
  if (dims && dims.width > 0 && dims.height > 0) metaParts.push(`W: ${dims.width}px`, `H: ${dims.height}px`);
  if (bytes !== null) metaParts.push(formatBytes(bytes));

  return (
    <div className={`${styles.shot} ${tone === 'base' ? styles.shotBase : styles.shotHead}`}>
      {caption && <span className={styles.caption}>{caption}</span>}
      <div className={`${styles.frame} ${tone === 'base' ? styles.frameBase : styles.frameHead}`}>
        {failed ? (
          <div className={styles.frameStatus}>{t('diff.image.failed')}</div>
        ) : (
          <img
            src={url}
            alt={alt}
            draggable={false}
            // docs/design.md §2 "画像" / #487: `.frame` shrinks to fit its
            // content, so a viewBox-only SVG (no intrinsic width) collapses to
            // 0×0 in WebKit under `max-width: 100%` alone. Pin the width once
            // loaded; `max-width: 100%` still scales it down to the pane.
            style={dims ? { width: `${normalizeImageDims(dims).width}px` } : undefined}
            onLoad={(e) => setDims({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
            onError={() => {
              setFailed(true);
              onFail?.();
              retrySnapshotImage(url);
            }}
          />
        )}
      </div>
      {metaParts.length > 0 && <span className={styles.meta}>{metaParts.join(' · ')}</span>}
    </div>
  );
}

/**
 * One image inside a Swipe/Onion `.stage` — drawn at its OWN natural size,
 * scaled proportionally with the stage (review fix m2: replaces the
 * earlier `width: 100%; height: 100%; object-fit: cover`, which
 * stretched/cropped whichever image was smaller than the other whenever
 * base and head differ in pixel size — GitHub's own image diff never does
 * that).
 *
 * The OUTER `.layer` div always covers the stage's full box (`inset: 0`,
 * unaffected by this particular image's own smaller size) — that's what
 * keeps `outerStyle`'s `clip-path` (Swipe) percentages in STAGE
 * coordinates rather than this image's own (possibly smaller) box; see
 * `SwipeView`'s own doc for why that matters. The `<img>` itself is then
 * absolutely positioned at the layer's own top-left corner, sized via
 * `stageLayerPercent` (`lib/imageStage.ts`) to a PERCENTAGE of that same
 * full-stage box — so it scales right along with the stage on resize with
 * no `ResizeObserver`/recompute needed, the same trick the outer clip-path
 * itself already relies on (a percentage is always relative to the
 * element's own current box, whatever that currently renders as).
 *
 * `stage` is `null` until at least one side has loaded (`maxStageSize`,
 * computed by `SwipeView`/`OnionView`) — this image's own `<img>` still
 * renders in that case (so it can load and report its OWN dims up via
 * `onDims`, which is what lets the OTHER side's stage size include it),
 * just `visibility: hidden` rather than sized/positioned at all, so
 * nothing flashes at the wrong size for an instant. A sizeless (0×0 —
 * review fix n-b) load is normalized via `normalizeImageDims` BEFORE it's
 * stored/reported at all, so this side's own percentage sizing and
 * `maxStageSize`'s stage-wide one always agree.
 *
 * On a load FAILURE (review fix n-c), this renders NOTHING at all — no
 * "Failed to load image" text inside `.layer` the way an earlier version
 * did, since `.layer` always covers the stage's FULL box (`inset: 0`,
 * `.layerImg`'s own comment) and would otherwise sit on top of whatever
 * the OTHER, successfully-loaded side is showing underneath. `onFailed` is
 * how this reports the failure up instead — `SwipeView`/`OnionView` show a
 * small muted note BELOW the stage instead (`stageFailureNote`,
 * `lib/imageStage.ts`).
 *
 * Keyed by `src` at every call site (review fix n1) — see `Frame`'s own
 * doc on why: `dims`/`failed` are local state that must reset, not persist
 * stale, across a `src` change.
 */
function StageLayer({
  src,
  alt,
  stage,
  onDims,
  onFailed,
  outerStyle,
  onFail,
}: {
  src: string;
  alt: string;
  stage: ImageDims | null;
  onDims: (dims: ImageDims) => void;
  onFailed: (failed: boolean) => void;
  outerStyle?: CSSProperties;
  /** docs/design.md §2 "画像" LFS section — see `Frame`'s own doc on the
   * same prop. */
  onFail?: () => void;
}) {
  const [dims, setDims] = useState<ImageDims | null>(null);
  const [failed, setFailed] = useState(false);
  const percent = stage && dims ? stageLayerPercent(dims, stage) : null;

  if (failed) {
    return <div className={styles.layer} style={outerStyle} />;
  }
  return (
    <div className={styles.layer} style={outerStyle}>
      <img
        src={src}
        alt={alt}
        draggable={false}
        className={styles.layerImg}
        style={
          percent
            ? { width: `${percent.widthPct}%`, height: `${percent.heightPct}%`, visibility: 'visible' }
            : { visibility: 'hidden' }
        }
        onLoad={(e) => {
          const next = normalizeImageDims({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight });
          setDims(next);
          onDims(next);
        }}
        onError={() => {
          setFailed(true);
          onFailed(true);
          onFail?.();
          retrySnapshotImage(src);
        }}
      />
    </div>
  );
}

/**
 * Swipe mode: the head ("After") and base ("Before") images both drawn into
 * the SAME `.stage` (review fix m2 — see `StageLayer`'s own doc for why
 * each is sized/positioned proportionally rather than stretched), with
 * "Before" additionally clipped to the left `percent`% via `clip-path:
 * inset()` on its OUTER (full-stage) layer — percentages there are
 * relative to that layer's OWN box, which always exactly matches `.stage`
 * (`inset: 0`) regardless of either image's own natural size, so this
 * needs no pixel measurement to stay correct across a resize.
 *
 * `.stage` itself is sized via inline `width`/`aspect-ratio` from
 * `maxStageSize` (`lib/imageStage.ts`) — `width: <natural>px`, capped by
 * this module's own `max-width` (`calc(100% - 2px)`, review fix r2 — see
 * `.stage`'s own CSS comment on why the `-2px`) — which is what actually
 * shrinks the WHOLE stage (and, along with it, every `StageLayer`'s own
 * percentage-sized image) down to fit its pane as ONE unit, with no
 * explicit JS scale factor or `ResizeObserver`: the browser keeps the
 * aspect ratio locked as `max-width` caps the rendered width, and every
 * child's own sizing is already a percentage of that same content box.
 *
 * Pointer Events + `setPointerCapture`, same drag idiom as
 * `SidebarResizer.tsx` — dragging past the stage's own edges keeps
 * delivering `pointermove` here instead of losing the drag. `setFromClientX`
 * measures off `clientLeft`/`clientWidth` (review fix n-a), not
 * `getBoundingClientRect()` directly — `clientWidth` excludes `.stage`'s own
 * 1px border (and any padding, though there is none here) the way
 * `getBoundingClientRect().width` doesn't, so the pointer position this
 * computes lines up with the CONTENT box the clip-path/image percentages
 * are actually measured against (`.layer`'s `inset: 0` is relative to that
 * same content box — see `.stage`'s own `box-sizing: content-box` comment
 * in the CSS) rather than being off by the border's width.
 *
 * The handle is a focusable `role="slider"` (`lib/shortcuts.ts`'s own
 * `'image diff swipe'` scope documents its ArrowLeft/ArrowRight step;
 * review fix n6 adds Home/End, `aria-valuetext`, and `aria-orientation`) —
 * `nextSwipePercent` (`lib/imageStage.ts`) is the actual keyboard step
 * logic, pulled out for its own pinned test (review fix n11, since this
 * repo has no component-test setup to mount `SwipeView` itself).
 *
 * Review fix u3: the `.handle` DIV below is only the wider (~14px) pointer/
 * focus hit area and the `role="slider"`/keyboard wiring — the divider's
 * actual VISIBLE mark is a thin `var(--accent)` line drawn by its own CSS
 * `::before` (`.handle::before`, `ImageDiff.module.css`), spanning the
 * stage's full height rather than the earlier 10×22 pill, which only
 * covered the stage's vertical middle. `.handle` itself stays invisible —
 * same "hit target wider than what's drawn" idiom `SidebarResizer.module.css`'s
 * own resizer uses — so there's exactly ONE line at the divider position:
 * the `::before` line, not also a border/shadow drawn anywhere ELSE at that
 * same x (the clipped "Before" layer's own clip-path edge, immediately
 * beside it, draws nothing on its own — a `clip-path` only hides content,
 * it never paints an edge).
 */
function SwipeView({
  baseUrl,
  headUrl,
  onFail,
}: {
  baseUrl: string;
  headUrl: string;
  /** docs/design.md §2 "画像" LFS section — see `Frame`'s own doc on the
   * same prop; passed through to both `StageLayer`s here. */
  onFail?: () => void;
}) {
  const t = useT();
  const [percent, setPercent] = useState(50);
  const [baseDims, setBaseDims] = useState<ImageDims | null>(null);
  const [headDims, setHeadDims] = useState<ImageDims | null>(null);
  const [baseFailed, setBaseFailed] = useState(false);
  const [headFailed, setHeadFailed] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const stage = maxStageSize(baseDims, headDims);
  const failureNote = stageFailureNote(baseFailed, headFailed, t);

  const setFromClientX = useCallback((clientX: number) => {
    const stageEl = stageRef.current;
    if (!stageEl) return;
    const rect = stageEl.getBoundingClientRect();
    const contentLeft = rect.left + stageEl.clientLeft;
    const contentWidth = stageEl.clientWidth;
    const pct = contentWidth > 0 ? ((clientX - contentLeft) / contentWidth) * 100 : 50;
    setPercent(clampPercent(pct));
  }, []);

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    draggingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    setFromClientX(e.clientX);
  }
  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    setFromClientX(e.clientX);
  }
  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }
  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const next = nextSwipePercent(percent, e.key);
    if (next === null) return;
    e.preventDefault();
    setPercent(next);
  }

  return (
    <div className={styles.stageWrap}>
      <div
        ref={stageRef}
        // review fix r1: `.stageLoading`'s own `min-height` only applies
        // while `stage` is still null — see that class's own comment for
        // why leaving it on `.stage` unconditionally fought the inline
        // `aspect-ratio` for anything shorter than 48px tall.
        className={stage ? styles.stage : `${styles.stage} ${styles.stageLoading}`}
        style={stage ? { width: stage.width, aspectRatio: `${stage.width} / ${stage.height}` } : undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <StageLayer
          key={headUrl}
          src={headUrl}
          alt={t('diff.image.after')}
          stage={stage}
          onDims={setHeadDims}
          onFailed={setHeadFailed}
          onFail={onFail}
        />
        <StageLayer
          key={baseUrl}
          src={baseUrl}
          alt={t('diff.image.before')}
          stage={stage}
          onDims={setBaseDims}
          onFailed={setBaseFailed}
          outerStyle={{ clipPath: `inset(0 ${100 - percent}% 0 0)` }}
          onFail={onFail}
        />
        <div
          className={styles.handle}
          style={{ left: `${percent}%` }}
          role="slider"
          tabIndex={0}
          aria-label={t('diff.image.swipePosition')}
          aria-orientation="horizontal"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
          aria-valuetext={t('diff.image.swipeValue', { n: Math.round(percent) })}
          onKeyDown={handleKeyDown}
        />
      </div>
      {failureNote && <div className={styles.stageNote}>{failureNote}</div>}
    </div>
  );
}

/**
 * Onion skin mode: base ("Before") and head ("After") both drawn into the
 * same `.stage` as Swipe (review fix m2 — see `StageLayer`'s own doc), each
 * on its own outer layer's `opacity` in place of Swipe's `clip-path`.
 *
 * Review fix u2: CROSS-fades both sides — Before at `1 - opacity/100`,
 * After at `opacity/100` — rather than only fading After in over an
 * always-opaque Before. With only After fading (the earlier version),
 * Before stayed fully visible underneath everywhere After had any
 * transparency of its own (a PNG with an alpha channel, or simply not
 * covering the whole stage — see `StageLayer`'s own doc on why an image
 * smaller than the stage doesn't fill it), so even at the 100% ("After")
 * end of the slider, Before could still show through. Cross-fading both
 * means the 0%/100% ends genuinely show ONLY Before/ONLY After — and the
 * checkerboard (`.stage`'s own background) still shows through both at any
 * point in between, wherever NEITHER side has an opaque pixel.
 *
 * Defaults to 50%, per the agreed mock.
 */
function OnionView({
  baseUrl,
  headUrl,
  onFail,
}: {
  baseUrl: string;
  headUrl: string;
  /** docs/design.md §2 "画像" LFS section — see `Frame`'s own doc on the
   * same prop; passed through to both `StageLayer`s here. */
  onFail?: () => void;
}) {
  const t = useT();
  const [opacity, setOpacity] = useState(50);
  const [baseDims, setBaseDims] = useState<ImageDims | null>(null);
  const [headDims, setHeadDims] = useState<ImageDims | null>(null);
  const [baseFailed, setBaseFailed] = useState(false);
  const [headFailed, setHeadFailed] = useState(false);
  const stage = maxStageSize(baseDims, headDims);
  const failureNote = stageFailureNote(baseFailed, headFailed, t);

  return (
    <div className={styles.onionWrap}>
      <div
        // review fix r1 — see `SwipeView`'s own comment on `.stageLoading`.
        className={stage ? styles.stage : `${styles.stage} ${styles.stageLoading}`}
        style={stage ? { width: stage.width, aspectRatio: `${stage.width} / ${stage.height}` } : undefined}
      >
        <StageLayer
          key={baseUrl}
          src={baseUrl}
          alt={t('diff.image.before')}
          stage={stage}
          onDims={setBaseDims}
          onFailed={setBaseFailed}
          outerStyle={{ opacity: 1 - opacity / 100 }}
          onFail={onFail}
        />
        <StageLayer
          key={headUrl}
          src={headUrl}
          alt={t('diff.image.after')}
          stage={stage}
          onDims={setHeadDims}
          onFailed={setHeadFailed}
          outerStyle={{ opacity: opacity / 100 }}
          onFail={onFail}
        />
      </div>
      {failureNote && <div className={styles.stageNote}>{failureNote}</div>}
      <div className={styles.onionSlider}>
        <span className={styles.onionBefore}>{t('diff.image.before')}</span>
        <input
          type="range"
          min={0}
          max={100}
          value={opacity}
          onChange={(e) => setOpacity(clampPercent(Number(e.target.value)))}
          aria-label={t('diff.image.onionOpacity')}
        />
        <span className={styles.onionAfter}>{t('diff.image.after')}</span>
      </div>
    </div>
  );
}
