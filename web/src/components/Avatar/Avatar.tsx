// Shared by `ThreadCard.tsx` (§16 "スレッド") and `ConversationPanel.tsx`
// (§16 "Conversation") — pulled out of `ThreadCard.tsx` (#41 stage 2 review)
// so the same avatar rendering isn't hand-duplicated per caller.

import type { ThreadAuthor } from '../../api/types';
import styles from './Avatar.module.css';

/** One author's avatar: an `<img>` when `author.avatar_url` names one, or
 * a bare placeholder that just shows the `--track-bg` circle otherwise (a
 * "ghost" — deleted-account — author carries an empty `avatar_url`, see
 * `ThreadAuthor`'s own doc) — an EMPTY `src` isn't used for that case
 * (some browsers treat it as "reload the current page"). `alt=""`: the
 * login text right next to it already names the author, so a screen
 * reader doesn't need the image described a second time. `loading="lazy"`/
 * `referrerPolicy="no-referrer"`: a third-party (GitHub-hosted) image this
 * app shouldn't block rendering on or leak its own referrer to. */
export function Avatar({ author }: { author: ThreadAuthor }) {
  const cls = author.bot ? `${styles.avatar} ${styles.avatarBot}` : styles.avatar;
  if (!author.avatar_url) return <span className={cls} aria-hidden="true" />;
  return <img className={cls} src={author.avatar_url} alt="" loading="lazy" referrerPolicy="no-referrer" />;
}
