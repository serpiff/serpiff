// The words of the dialogs the app raises (docs/design.md §48 「アプリ内の確認と知らせ」, §44 「アプリのダイアログの文言
// （Issue #861）」). The app sends a kind and its values; the text is put together here from the dictionary.

import type { Lang, T } from '../../i18n';
import type { AppDialogKind } from '../../lib/tauri';

/** The heading of the dialogs of a menu action that failed (the OS dialogs they replaced were titled so). */
const MENU_TITLE = 'serpiff';

export interface AppDialogText {
  title: string;
  body: string;
}

/**
 * The heading and the body of `dialog`. The update question ends with the sentence about the conversations that
 * resume (§67) when there are any: joined by a space in English, and by the stop the Japanese text lacks.
 */
export function appDialogText(dialog: AppDialogKind, t: T, lang: Lang): AppDialogText {
  switch (dialog.kind) {
    case 'updateAvailable': {
      const body = t('appDialog.updateAvailable', { new: dialog.newVersion, current: dialog.currentVersion });
      if (dialog.chats === 0) return { title: t('appDialog.title.updateAvailable'), body };
      const note = t('appDialog.chatsResume', { count: dialog.chats });
      return { title: t('appDialog.title.updateAvailable'), body: `${body}${lang === 'ja' ? '。' : ' '}${note}` };
    }
    case 'upToDate':
      return { title: t('appDialog.title.upToDate'), body: t('appDialog.upToDate', { current: dialog.currentVersion }) };
    case 'updateCheckFailed':
      return { title: t('appDialog.title.checkFailed'), body: dialog.error };
    case 'updateFailed':
      return { title: t('appDialog.title.updateFailed'), body: dialog.error };
    case 'updateNotABundle':
      return { title: t('appDialog.title.updateFailed'), body: t('appDialog.notABundle') };
    case 'openAtLoginFailed':
      return {
        title: MENU_TITLE,
        body: t(dialog.enable ? 'appDialog.openAtLoginTurnOnFailed' : 'appDialog.openAtLoginTurnOffFailed', { error: dialog.error }),
      };
  }
}
