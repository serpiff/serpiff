import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';

import { downloadPercent } from '../../api/voice';
import { useT } from '../../i18n';
import { type AttachRefusal, type ChatAttachment, checkMessageSize, checkSet, readAttachments, refusalMessage, toView } from '../../lib/chatAttachments';
import { commandWord, filterCommands, insertCommand, splitDescription } from '../../lib/chatCommands';
import { clearDraft, mergeDrafts, readDraft, writeDraft } from '../../lib/chatDrafts';
import {
  CHAT_EFFORT_LABEL,
  CHAT_MODE_LABEL_KEYS,
  CHAT_MODEL_LABEL,
  CHAT_MODELS,
  CHAT_MODES,
  type ChatEffort,
  type ChatMode,
  type ChatModel,
  type ChatState,
  chatModeOf,
  chatModelOf,
  effortLevelsOf,
  isChatEffort,
  isSendKey,
  roundEffort,
} from '../../lib/claudeChat';
import { isMac } from '../../lib/platform';
import { clock } from '../../lib/voicePcm';
import { isModalDialogOpen } from '../../lib/searchBar';
import { isReachable, isVoiceShortcut, receivesVoiceShortcut, VOICE_ACTIVE_ATTR, VOICE_SHORTCUT_LABEL } from '../../lib/voiceShortcut';
import { useCan } from '../../lib/useCan';
import { selectIsNarrow, useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { Select } from '../Field/Select';
import { TextArea } from '../Field/TextArea';
import { CloseButton } from '../IconButton/CloseButton';
import { IconButton } from '../IconButton/IconButton';
import { ArrowUpIcon } from '../Icons/ArrowUpIcon';
import { MicIcon } from '../Icons/MicIcon';
import { PaperclipIcon } from '../Icons/PaperclipIcon';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { StopIcon } from '../Icons/StopIcon';
import { AttachmentChips } from './AttachmentChips';
import styles from './ClaudeChat.module.css';
import { useVoiceInput } from './useVoiceInput';
import type { VoiceInitial, VoiceNotice } from './useVoiceInput';
import { VoiceModelDialog } from './VoiceModelDialog';

interface Props {
  /** A question waiting for an answer (docs/design.md §87): it shows in the box's place. The text, the files and the rest stay mounted, only hidden, so what was typed is still there after; Stop and the model, mode and effort stay. */
  asking?: ReactNode;
  /** Whether a turn is in progress: the button is Stop (`interrupt`) instead of Send. */
  busy: boolean;
  /** The connection is up and the server's state is known; until then a message stays in the box. */
  ready: boolean;
  /** Whether the message was taken; the box is emptied only then. */
  onSend: (text: string, attachments: ChatAttachment[]) => boolean;
  onInterrupt: () => void;
  /** Asks for the skills and commands of the completion (§73): called when the box newly starts with a `/` (the server answers once per connection, and again after a failure). */
  onListCommands?: (again?: boolean) => void;
  /** What `claude` reported (while a process runs it wins over the saved `model` / `mode`; Bypass cannot be chosen then). */
  chat: Pick<ChatState, 'running' | 'model' | 'mode' | 'effort' | 'models' | 'commands'> & Partial<Pick<ChatState, 'scheduledRun'>>;
  /** The saved choices, shown while no process runs (what the next `start` uses). */
  model: ChatModel;
  effort: ChatEffort;
  mode: ChatMode;
  onModel: (model: ChatModel) => void;
  onEffort: (effort: ChatEffort) => void;
  onMode: (mode: ChatMode) => void;
  restored?: { seq: number; text: string; attachments?: ChatAttachment[] } | null;
  /** Replaces the box's text and takes the focus (the message of a rewound conversation, docs/design.md §61). */
  prefill?: { seq: number; text: string } | null;
  /** The same, from a suggestion's "Ask" (docs/design.md §84): replaces the box's text and takes the focus. A second source so that it does not share a counter with `prefill`. */
  fill?: { seq: number; text: string } | null;
  /** Told whenever the box goes from empty to filled or back (the rewind dialog warns about replacing it). */
  onFilledChange?: (filled: boolean) => void;
  /** The messages the Up key goes back through, oldest first (docs/design.md §110). Called when going back starts, so it is not computed on each render. */
  history?: () => readonly string[];
  /** Files dropped on the chat (the chat's area is the drop target, §63); each new `seq` is a drop to attach. */
  dropped?: { seq: number; files: File[] } | null;
  /** Called once the files of `restored` are in the row (the state can drop them). */
  onRestoredTaken?: () => void;
  /** The row and the line under it at the start (for Storybook). */
  initialAttachments?: ChatAttachment[];
  initialRefusal?: AttachRefusal | null;
  /** The text at the start (for Storybook). */
  initialText?: string;
  /** The states of voice input at the start (for Storybook). */
  initialVoice?: VoiceInitial;
  /**
   * The chat frame this box belongs to (`sessionId:chatId`): its text and row are kept under it while the box is
   * gone, and come back when the box is made again (docs/design.md §66). Without it nothing is kept.
   * It may change while the box is mounted (the Develop screen's chat gets its row's id once the row appears): what is kept
   * under the new key (and the fallback key) is then put in front of the box's text and row, the box's content is written
   * under the new key and the old key's draft is cleared.
   */
  draftKey?: string;
  /**
   * A second key whose draft belongs to this box too (the Develop screen's first chat: what was typed before its row
   * appeared is under `sessionId:`). When the box is made it is merged with the draft of `draftKey` (the older first); when it appears or changes later it is put in front of the box's content. Then it is cleared (§66).
   */
  draftFallbackKey?: string;
}

/**
 * The message box (docs/design.md §47 "画面", "入力欄の形"): one rounded frame holding the attachment row, the line of
 * what was turned away, the borderless text area and the foot (clip, model, mode, send key, Send / Stop). Enter and
 * ⌘/Ctrl+Enter send and Shift+Enter is a new line; the send-key select in the foot (`chatCmdEnterToSend`, all sessions) makes ⌘/Ctrl+Enter the only send key, Enter a new
 * line. The Enter that confirms an IME composition sends nothing in either mode. While a turn runs the box stays usable and the
 * button is Stop: a message sent then is stacked up on `claude`'s side, and only while a
 * permission request waits does the chat hold it back itself (the queue) to send it after the
 * answer. `restored` puts text back in the box (the queue of a conversation that ended).
 * Attachments (docs/design.md §63): the clip button, a drop (`dropped`) and ⌘V of a file add them to the row above the box;
 * what is turned away gets one line under the row, until the next attach, send or remove.
 * Voice input (docs/design.md §82): the microphone button after the clip records, the server turns it into text, and the text is put
 * at the caret (`useVoiceInput` holds the states; the box only draws them and inserts).
 */
const NO_FILES: ChatAttachment[] = [];
/**
 * Going back through earlier input with the Up key (docs/design.md §110). `list` is the order when it started and is used until
 * it ends; `draft` is what was in the box (its caret was at the start); `moved` is set once the caret was moved by hand (then Up / Down are the
 * browser's again, except Up at the start and Down at the end). */
interface Recall {
  list: readonly string[];
  index: number;
  draft: string;
  moved: boolean;
}
/** The text area stops growing at this height (px) and scrolls. */
const MAX_INPUT_HEIGHT = 160;
/** The narrow screen's box width (px) from which model, mode and effort are one row above the text (docs/design.md §98); narrower, they are in the `Settings` sheet. */
const SETTINGS_ROW_MIN_WIDTH = 400;

/** The line above the box for what voice input has to say (§82); `info` is a plain note, not a refusal or a failure. */
function voiceNoticeText(notice: VoiceNotice, t: ReturnType<typeof useT>): string {
  switch (notice.kind) {
    case 'denied':
      return t('voice.notice.denied');
    case 'noDevice':
      return t('voice.notice.noDevice');
    case 'unavailable':
      return t('voice.notice.unavailable');
    case 'empty':
      return t('voice.notice.empty');
    case 'invalid':
      return t('voice.notice.invalid');
    case 'cancelled':
      return t('voice.notice.cancelled');
    case 'interrupted':
      return t('voice.notice.interrupted');
    case 'downloadStopped':
      return t('voice.notice.downloadStopped');
    case 'modelReady':
      return t('voice.notice.modelReady');
    case 'failed':
      return notice.message === '' ? t('voice.notice.failed') : t('voice.notice.failedWith', { message: notice.message });
  }
}

export function ChatComposer({ asking, busy, ready, onSend, onInterrupt, onListCommands, chat, model, effort, mode, onModel, onEffort, onMode, restored = null,
  prefill = null,
  fill = null,
  onFilledChange,
  history,
  dropped = null,
  onRestoredTaken,
  initialAttachments = NO_FILES,
  initialRefusal = null,
  initialText = '',
  initialVoice,
  draftKey,
  draftFallbackKey,
}: Props) {
  const t = useT();
  // Attachments and voice input are not offered from outside, nor on the narrow screen (§98): no button, no drop, no paste, no shortcut.
  const canAttach = useCan('chatAttach');
  const canVoice = useCan('voiceInput');
  // Read by `addFiles`, which the drop's effect calls: the width and the host are not what that effect restarts on.
  const canAttachRef = useRef(canAttach);
  useEffect(() => {
    canAttachRef.current = canAttach;
  });
  const sendKeyName = isMac ? '⌘+Enter' : 'Ctrl+Enter';
  // The narrow screen (docs/design.md §98): Enter is a new line (the phone's Enter is meant as one, and there is no ⌘), Send is the button, and the choice of send key is not drawn.
  const narrow = useAppStore(selectIsNarrow);
  const savedCmdEnterOnly = useAppStore((s) => s.chatCmdEnterToSend);
  const cmdEnterOnly = savedCmdEnterOnly || narrow;
  const setCmdEnterOnly = useAppStore((s) => s.setChatCmdEnterToSend);
  // While a process runs, what `claude` reported wins over the saved choice.
  const shownModel = (chat.running ? chatModelOf(chat.model) : null) ?? model;
  // The efforts the model takes (`[]`: none, so the Select is not drawn); the choice is shown rounded to them, the saved one untouched.
  // A running model that is none of the aliases is not looked up as the saved one.
  const effortAlias = chat.running && chat.model !== null ? chatModelOf(chat.model) : model;
  const effortLevels = effortLevelsOf(chat.models, chat.running ? chat.model : null, effortAlias);
  const shownEffort = roundEffort((chat.running && isChatEffort(chat.effort) ? chat.effort : null) ?? effort, effortLevels);
  const shownMode = (chat.running ? chatModeOf(chat.mode) : null) ?? mode;
  // The server refuses a change while a scheduled run goes (§77): the choices wait for it to end.
  const inRun = chat.scheduledRun != null;
  const runTitle = inRun ? t(chat.scheduledRun?.trigger === 'worker' ? 'claudeChat.run.selectsLockedWorker' : chat.scheduledRun?.trigger === 'github' ? 'claudeChat.run.selectsLockedGithub' : chat.scheduledRun?.trigger === 'look_around' ? 'claudeChat.run.selectsLockedLookAround' : 'claudeChat.run.selectsLocked') : undefined;
  const [kept] = useState(() => (draftKey === undefined ? undefined : mergeDrafts(readDraft(draftKey), draftFallbackKey === undefined ? undefined : readDraft(draftFallbackKey))));
  const [text, setText] = useState(kept?.text ?? initialText);
  const [recall, setRecall] = useState<Recall | null>(null);
  // For the callbacks that cannot depend on it (voice input); not read while rendering.
  const recallingRef = useRef(false);
  useEffect(() => {
    recallingRef.current = recall !== null;
  });
  // The completion of skills and commands (docs/design.md §73), below.
  const [caret, setCaret] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);
  // Only a box the reader is in opens it: a draft or a restored text that starts with `/` must not start `claude` by the
  // panel being opened (§73).
  const [focused, setFocused] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const [pick, setPick] = useState({ query: '', index: 0 });
  const [attachments, setAttachments] = useState<ChatAttachment[]>(kept?.attachments ?? initialAttachments);
  const [refusal, setRefusal] = useState<AttachRefusal | null>(initialRefusal);
  // Files being read: a message is not sent meanwhile (they would miss it and wait for the next).
  const [reading, setReading] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const current = useRef(kept?.attachments ?? initialAttachments);
  // When the key or the fallback key changes (a Develop chat whose row has appeared, or that became the first one), what is
  // kept under them is put together with what is in the box (kept first), then the box moves to the new key. What is
  // under the key the box already had is the box's own, so it is not read again. Nothing is cleared before it is merged in.
  const [seenRestore, setSeenRestore] = useState(restored?.seq ?? 0);
  // Bumped when the draft came back while the caret is the draft's (the start): the text area's caret is put there too (below).
  const [homeSeq, setHomeSeq] = useState(0);
  const seenHome = useRef(0);
  const [seenKey, setSeenKey] = useState(draftKey);
  const [seenFallback, setSeenFallback] = useState(draftFallbackKey);
  // The attachments that were merged in at the front of the row: the ref of the reads takes them in the effect (once each).
  const [mergedIn, setMergedIn] = useState<ChatAttachment[] | null>(null);
  const takenMergedIn = useRef<ChatAttachment[] | null>(null);
  // A key change or a restore while going back (§110): the draft comes back first (once, here, before the merges below that work on it
  // by updaters), the going back ends.
  if (recall !== null && (draftKey !== seenKey || draftFallbackKey !== seenFallback || (restored !== null && restored.seq !== seenRestore))) {
    setRecall(null);
    setText(recall.draft);
    // The draft's own caret was at the start. What is put in front of it below sets the caret to the end (null) again.
    setCaret(0);
    setHomeSeq((n) => n + 1);
  }
  if (draftKey !== seenKey || draftFallbackKey !== seenFallback) {
    setSeenKey(draftKey);
    setSeenFallback(draftFallbackKey);
    if (draftKey !== undefined) {
      const own = draftKey === seenKey ? undefined : readDraft(draftKey);
      const fallback = draftFallbackKey === undefined || draftFallbackKey === seenKey ? undefined : readDraft(draftFallbackKey);
      const stored = mergeDrafts(own, fallback);
      if (stored !== undefined) {
        // Updater functions, like a restore: an update still waiting (a file just read) is not overwritten.
        // Only what is put in front of the text moves the caret to the end; attachments alone leave the draft's (while going back, the start).
        if (stored.text.trim() !== '' || recall === null) setCaret(null);
        setText((prev) => mergeDrafts(stored, { text: prev, attachments: [], at: Infinity })?.text ?? prev);
        setAttachments((prev) => [...stored.attachments, ...prev]);
        setMergedIn([...stored.attachments]);
      }
    }
  }
  const writtenKey = useRef(draftKey);
  useEffect(() => {
    const before = writtenKey.current;
    writtenKey.current = draftKey;
    if (before !== draftKey && before !== undefined) clearDraft(before);
    if (mergedIn !== null && takenMergedIn.current !== mergedIn) {
      // The row has them in front now: the ref that reads are judged against follows (like a restore).
      takenMergedIn.current = mergedIn;
      current.current = [...mergedIn, ...current.current];
    }
    if (draftFallbackKey !== undefined && draftFallbackKey !== draftKey) clearDraft(draftFallbackKey);
    // Going back (§110): what is kept is the draft, not the message that is shown.
    if (draftKey !== undefined) writeDraft(draftKey, recall === null ? text : recall.draft, attachments);
  }, [draftKey, draftFallbackKey, text, recall, attachments, mergedIn]);
  if (restored !== null && restored.seq !== seenRestore) {
    setSeenRestore(restored.seq);
    // A blank text puts nothing in front of the draft: its caret (set above while going back) stays.
    if (restored.text.trim() !== '' || recall === null) setCaret(null);
    setText((prev) => (prev === '' ? restored.text : restored.text.trim() === '' ? prev : `${restored.text}\n\n${prev}`));
    if (restored.attachments !== undefined && restored.attachments.length > 0) {
      const back = restored.attachments;
      setAttachments((prev) => [...back, ...prev]);
    }
  }
  // The files are in the row now (the render above put them there): the ref that the next read is
  // judged against takes them too, and the state can drop its copy. Once per restore.
  const takenSeq = useRef(restored?.seq ?? 0);
  const restoredFiles = restored?.attachments;
  const restoredSeq = restored?.seq ?? 0;
  useEffect(() => {
    if (restoredFiles === undefined || restoredFiles.length === 0 || takenSeq.current === restoredSeq) return;
    takenSeq.current = restoredSeq;
    current.current = [...restoredFiles, ...current.current];
    onRestoredTaken?.();
  }, [restoredSeq, restoredFiles, onRestoredTaken]);

  // Reads go one after another, each judged against what is attached when it starts. `current` is
  // the owner of that list (changed at once by every handler); the state only draws it. What a
  // read adds goes into the state by an updater, so nothing changed meanwhile is overwritten.
  const chain = useRef<Promise<void>>(Promise.resolve());
  function addFiles(files: File[]) {
    if (files.length === 0 || !canAttachRef.current) return;
    setReading((n) => n + 1);
    chain.current = chain.current.then(async () => {
      try {
        const result = await readAttachments(files, current.current);
        current.current = [...current.current, ...result.added];
        setAttachments((prev) => [...prev, ...result.added]);
        setRefusal(result.refusal);
      } catch {
        setRefusal({ code: 'unsupported', name: files[0]?.name ?? '' });
      } finally {
        setReading((n) => n - 1);
      }
    });
  }
  const seenDrop = useRef(0);
  useEffect(() => {
    if (dropped === null || dropped.seq === seenDrop.current) return;
    seenDrop.current = dropped.seq;
    addFiles(dropped.files);
  }, [dropped]);

  // An empty text file is attached on purpose: the API takes it (measured 2026-11-14, claude 2.1.319);
  // an empty image or PDF is refused when it is read.
  const canSend = (text.trim() !== '' || attachments.length > 0) && reading === 0;

  const [seenPrefill, setSeenPrefill] = useState(prefill?.seq ?? 0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  if (prefill !== null && prefill.seq !== seenPrefill) {
    setSeenPrefill(prefill.seq);
    setText(prefill.text);
    setRecall(null);
    setCaret(null);
  }
  const [seenFill, setSeenFill] = useState(fill?.seq ?? 0);
  if (fill !== null && fill.seq !== seenFill) {
    setSeenFill(fill.seq);
    setText(fill.text);
    setRecall(null);
    setCaret(null);
  }
  const prefillSeq = (prefill?.seq ?? 0) + (fill?.seq ?? 0);
  const focusedSeq = useRef(prefillSeq);
  useEffect(() => {
    if (focusedSeq.current === prefillSeq) return;
    focusedSeq.current = prefillSeq;
    const el = inputRef.current;
    if (el === null) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [prefillSeq]);
  // The box grows with its text up to MAX_INPUT_HEIGHT, then scrolls. `field-sizing: content` is not used: WKWebView
  // (Safari) may lack it. The observer is made once; it refits when the width changes
  // (the text wraps differently). The send-key select is a dependency of nothing here: the placeholder it changes may
  // wrap differently, so it refits too.
  // Measuring needs `height: auto` for a moment. The surrounding box is held at its current height meanwhile
  // (`min-height`), so the conversation above does not widen and get its scrollTop clamped near the end, which a
  // keystroke that does not change the height must not cause (docs/design.md §47).
  // Hidden (`display: none`, §71) `scrollHeight` is 0: the previous height stays, and the observer refits once visible.
  const boxRef = useRef<HTMLDivElement>(null);
  const fit = useCallback(() => {
    const el = inputRef.current;
    if (el === null) return;
    const box = boxRef.current;
    const prevMin = box?.style.minHeight ?? '';
    const prevHeight = el.style.height;
    try {
      if (box !== null) box.style.minHeight = `${box.getBoundingClientRect().height}px`;
      el.style.height = 'auto';
      const content = el.scrollHeight;
      el.style.height = content === 0 ? prevHeight : `${Math.min(content, MAX_INPUT_HEIGHT)}px`;
    } finally {
      if (box !== null) box.style.minHeight = prevMin;
    }
  }, []);
  useLayoutEffect(() => {
    fit();
  }, [fit, text, cmdEnterOnly]);
  useEffect(() => {
    const el = inputRef.current;
    if (el === null || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fit]);
  // The completion of skills and commands (docs/design.md §73). It is open while the first word is a `/...` the caret is in,
  // until Esc closes it (it stays closed while that goes on being typed; a word typed anew opens it again).
  const listId = useId();
  const word = commandWord(text, Math.min(caret ?? text.length, text.length));
  const triggered = word !== null;
  // While going back (§110) a message that starts with `/` opens nothing and asks for nothing (it would start `claude`); editing it ends the going back and opens it.
  const recalling = recall !== null;
  // Closed by Esc stays closed until the text no longer starts with `/` (moving the caret out of the word and back does not open it again). Going back does not change it: the draft's text decides.
  if (!(recall === null ? text : recall.draft).startsWith('/') && dismissed) setDismissed(false);
  const shown = triggered && !recalling && focused && !dismissed && asking == null;
  const commands = chat.commands;
  const matches = shown && commands.status === 'ready' ? filterCommands(commands.list, word.query) : [];
  const popup: 'list' | 'loading' | null = !shown ? null : commands.status === 'loading' ? 'loading' : matches.length > 0 ? 'list' : null;
  const active = word !== null && pick.query === word.query ? Math.min(pick.index, Math.max(matches.length - 1, 0)) : 0;
  const optionId = (i: number) => `${listId}-option-${i}`;
  // Not while the connection is down: the request goes out as soon as `ready` is true again. A list or a failure
  // already there is the hook's to judge (once per connection; a failure is asked again, here, the next time a `/` starts).
  const wasTriggered = useRef(false);
  const wasReady = useRef(false);
  useEffect(() => {
    // A failure is asked again only when the `/` word was just started or the connection just became ready: not each time the
    // focus comes back (every ask starts `claude`).
    const again = (triggered && !recalling && !wasTriggered.current) || (ready && !wasReady.current);
    // A message gone back to that starts with `/` is a new start when it is edited (§110); the draft's caret is at the start, so it was no `/` word.
    wasTriggered.current = triggered && !recalling;
    wasReady.current = ready;
    if (triggered && !recalling && focused && ready) onListCommands?.(again);
  }, [triggered, recalling, focused, ready, onListCommands]);
  useEffect(() => {
    if (popup !== 'list') return;
    // The list's own scroll only (scrollIntoView would scroll the ancestors too).
    const list = listRef.current;
    const row = document.getElementById(optionId(active));
    if (list === null || row === null) return;
    const pad = 4;
    if (row.offsetTop - pad < list.scrollTop) list.scrollTop = Math.max(0, row.offsetTop - pad);
    else if (row.offsetTop + row.offsetHeight + pad > list.scrollTop + list.clientHeight) list.scrollTop = row.offsetTop + row.offsetHeight + pad - list.clientHeight;
  }, [popup, active]); // eslint-disable-line react-hooks/exhaustive-deps
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (seenHome.current === homeSeq) return;
    seenHome.current = homeSeq;
    const el = inputRef.current;
    if (caret !== 0 || el === null) return;
    el.setSelectionRange(0, 0);
    // The draft is shown from its start (the message gone back to may have scrolled the box).
    el.scrollTop = 0;
  }, [homeSeq, caret]);
  // The caret at the end of a long message that was gone back to is brought into view (setSelectionRange does not scroll).
  const pendingScroll = useRef<'start' | 'end' | null>(null);
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (pendingCaret.current === null || el === null) return;
    el.setSelectionRange(pendingCaret.current, pendingCaret.current);
    if (pendingScroll.current !== null) el.scrollTop = pendingScroll.current === 'end' ? el.scrollHeight : 0;
    pendingCaret.current = null;
    pendingScroll.current = null;
  });
  // Voice input (§82). The text is put where the caret is when it arrives (the box may have changed while the reader spoke),
  // by an updater like `restored` and `prefill`, so nothing typed meanwhile is overwritten; nothing is added around it.
  const rootRef = useRef<HTMLDivElement>(null);
  const micRef = useRef<HTMLButtonElement>(null);
  // An IME composition under way owns the box's text: the spoken text waits for `compositionend` (inserting now would be lost or break it).
  const composing = useRef(false);
  const waitingSpoken = useRef<string | null>(null);
  const insertSpoken = useCallback((spoken: string) => {
    if (composing.current) {
      waitingSpoken.current = (waitingSpoken.current ?? '') + spoken;
      return;
    }
    const el = inputRef.current;
    const from = el?.selectionStart ?? Number.MAX_SAFE_INTEGER;
    const to = el?.selectionEnd ?? from;
    const at = Math.min(from, el?.value.length ?? from);
    setText((prev) => {
      const a = Math.min(from, prev.length);
      const b = Math.min(Math.max(to, a), prev.length);
      return prev.slice(0, a) + spoken + prev.slice(b);
    });
    setCaret(at + spoken.length);
    // An edit ends the going back (§110): the draft is dropped, and the completion opens (an Esc before does not count).
    if (recallingRef.current) {
      setRecall(null);
      setDismissed(false);
    }
    pendingCaret.current = at + spoken.length;
    // The button had the focus (a click): the caret goes back to the box, ready to send. Somewhere else it stays.
    const active = document.activeElement;
    if (el !== null && (active === null || active === document.body || active === micRef.current)) el.focus({ preventScroll: true });
  }, []);
  const voice = useVoiceInput({ onText: insertSpoken, initial: initialVoice });
  const voicePhase = voice.phase;
  const voiceToggle = voice.toggle;
  const voiceDiscard = voice.discard;
  const endComposition = useCallback(() => {
    composing.current = false;
    // After the input event the composition's end brings (it may come after this event): the box's text is settled by then.
    setTimeout(() => {
      const waiting = waitingSpoken.current;
      waitingSpoken.current = null;
      if (waiting !== null && !composing.current) insertSpoken(waiting);
    }, 0);
  }, [insertSpoken]);
  // A recording whose box goes out of reach (the Develop chat while the changes show, a pop-out covering it) is thrown away: the
  // reader cannot see it, and the microphone must not stay open behind. No event says that a class or an attribute made it so, so the page's
  // attributes are watched from the start (the wait for the microphone's permission is long enough for the box to go) to the end of the
  // recording, and looked at once when the watch begins (it may have gone already). Only a change on the box or above it is looked
  // into: the meter's own style changes every 80 ms, and the text area's on each key.
  useEffect(() => {
    if (voicePhase !== 'recording' && voicePhase !== 'starting') return;
    const root = rootRef.current;
    if (root === null || typeof MutationObserver === 'undefined') return;
    const check = () => {
      if (!isReachable(root)) voiceDiscard(true);
    };
    check();
    const observer = new MutationObserver((records) => {
      if (records.some((r) => r.target === root || r.target.contains(root))) check();
    });
    observer.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'data-covered', 'inert'] });
    return () => observer.disconnect();
  }, [voicePhase, voiceDiscard]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not under a question (§87): the box that would take the words is hidden.
      if (!canVoice || asking != null || !isVoiceShortcut(e) || isModalDialogOpen() || !receivesVoiceShortcut(rootRef.current)) return;
      e.preventDefault();
      if (voicePhase === 'idle') inputRef.current?.focus({ preventScroll: true });
      voiceToggle();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [canVoice, asking, voicePhase, voiceToggle]);
  // A recording that is going when a question comes is thrown away (a transcription under way is let to end: its words go to the hidden box).
  const isAsking = asking != null;
  // The question went (the last one was answered): the focus, if it fell to the page or was in the box, goes back to the box.
  const wasAsking = useRef(false);
  useEffect(() => {
    const was = wasAsking.current;
    wasAsking.current = isAsking;
    if (!was || isAsking) return;
    const active = document.activeElement;
    if (active === null || active === document.body || rootRef.current?.contains(active) === true) inputRef.current?.focus({ preventScroll: true });
  }, [isAsking]);
  useEffect(() => {
    if (isAsking && (voicePhase === 'recording' || voicePhase === 'starting')) voiceDiscard(true);
  }, [isAsking, voicePhase, voiceDiscard]);
  const voiceRecording = voicePhase === 'recording';
  // `starting` is not busy: the button (like Esc) gives the start up. Another box holding the microphone, or a question / download of this one, keeps it from starting.
  const voiceBusy = voice.heldElsewhere || voicePhase === 'consent' || voicePhase === 'transcribing' || voicePhase === 'downloading';
  const voiceActive = voicePhase === 'starting' || voicePhase === 'recording' || voicePhase === 'transcribing';

  function accept(index: number) {
    const match = matches[index];
    if (match === undefined || word === null) return;
    const next = insertCommand(text, word.end, match.command.name);
    setText(next.text);
    setCaret(next.caret);
    pendingCaret.current = next.caret;
    inputRef.current?.focus();
  }

  // The caret as the text area has it. Where it is not at the end of the shown text, it was moved by hand (the caret this box puts at the end of what it shows
  // is not a move, so the `select` that follows it does not count), and Up / Down are the browser's again (§110).
  function noteCaret(el: HTMLTextAreaElement) {
    // This box is about to put the caret itself (the key that did it is in the same batch as the `select` it brings, with the old
    // closure and the old caret): not a move, and not to be written over what that key set.
    if (pendingCaret.current !== null) return;
    setCaret(el.selectionStart);
    if (recall !== null && !recall.moved && (el.selectionStart !== el.value.length || el.selectionEnd !== el.value.length)) {
      // Only for the very going back this was seen in: a step taken in the same batch wins.
      setRecall((r) => (r === recall ? { ...recall, moved: true } : r));
    }
  }
  /**
   * Up / Down for going back through earlier input (docs/design.md §110). Returns whether the key was taken (the browser's move is then
   * not wanted); with no history, or the caret elsewhere, it is not.
   */
  function goThroughHistory(el: HTMLTextAreaElement, up: boolean): boolean {
    const collapsed = el.selectionStart === el.selectionEnd;
    if (!collapsed) return false;
    const at = el.selectionStart;
    const end = at === el.value.length;
    if (recall === null) {
      if (!up || at !== 0) return false;
      const list = history?.() ?? [];
      const last = list.length - 1;
      if (last < 0) return false;
      show(list[last] ?? '');
      setRecall({ list, index: last, draft: text, moved: false });
      return true;
    }
    if (up) {
      // At the end of what was just put in the box (the caret not moved by hand) or at the start; otherwise the browser's move.
      if (!(at === 0 || (end && !recall.moved))) return false;
      if (recall.index > 0) {
        show(recall.list[recall.index - 1] ?? '');
        setRecall({ ...recall, index: recall.index - 1, moved: false });
      }
      return true;
    }
    if (!end) return false;
    if (recall.index + 1 < recall.list.length) {
      show(recall.list[recall.index + 1] ?? '');
      setRecall({ ...recall, index: recall.index + 1, moved: false });
    } else {
      // Past the newest: the draft is back, with the caret where it was (it was at the start).
      setText(recall.draft);
      setCaret(0);
      pendingCaret.current = 0;
      pendingScroll.current = 'start';
      setRecall(null);
    }
    return true;
  }
  function show(message: string) {
    setText(message);
    setCaret(message.length);
    pendingCaret.current = message.length;
    pendingScroll.current = 'end';
  }

  const filled = text.trim() !== '';
  useEffect(() => {
    onFilledChange?.(filled);
  }, [filled, onFilledChange]);

  function submit() {
    if (!ready || !canSend) return;
    // A restored queue and the row together can pass the limits.
    const over = checkSet(attachments) ?? checkMessageSize(text, attachments);
    if (over !== null) {
      setRefusal(over);
      return;
    }
    if (onSend(text.trim() === '' ? '' : text, attachments)) {
      setRecall(null);
      if (draftKey !== undefined) clearDraft(draftKey);
      if (draftFallbackKey !== undefined) clearDraft(draftFallbackKey);
      setText('');
      setCaret(null);
      current.current = [];
      setAttachments([]);
      setRefusal(null);
    }
  }
  function remove(index: number) {
    current.current = current.current.filter((_, i) => i !== index);
    setAttachments((prev) => prev.filter((_, i) => i !== index));
    setRefusal(null);
  }

  // Model, mode and effort (docs/design.md §47), drawn by a function (not a value): the React Compiler skips the component when this JSX is a value used in two places. On the narrow screen (§98) they are one row above the text when the box is wide enough for them (`SETTINGS_ROW_MIN_WIDTH`), else
  // behind one `Settings` button that opens a sheet; on the wide screen they are in the foot.
  const renderSelects = () => (
    <>
      <Select
        size="sm"
        variant="bare"
        displayLabel={CHAT_MODEL_LABEL[shownModel]}
        className={styles.modelSelect}
        value={shownModel}
        aria-label={t('claudeChat.model')}
        title={runTitle ?? t('claudeChat.model')}
        disabled={inRun}
        onChange={(e) => onModel(e.target.value as ChatModel)}
      >
        {CHAT_MODELS.map((m) => (
          <option key={m} value={m}>
            {CHAT_MODEL_LABEL[m]}
          </option>
        ))}
      </Select>
      {effortLevels.length > 0 && (
        <Select
          size="sm"
          variant="bare"
          displayLabel={CHAT_EFFORT_LABEL[shownEffort]}
          className={styles.effortSelect}
          value={shownEffort}
          aria-label={t('claudeChat.effort')}
          title={runTitle ?? t('claudeChat.effort')}
          disabled={inRun}
          onChange={(e) => onEffort(e.target.value as ChatEffort)}
        >
          {effortLevels.map((l) => (
            <option key={l} value={l}>
              {CHAT_EFFORT_LABEL[l]}
            </option>
          ))}
        </Select>
      )}
      <Select
        size="sm"
        variant="bare"
        displayLabel={t(CHAT_MODE_LABEL_KEYS[shownMode])}
        className={styles.footFixed}
        value={shownMode}
        aria-label={t('claudeChat.mode')}
        title={runTitle ?? t('claudeChat.mode')}
        disabled={inRun}
        onChange={(e) => onMode(e.target.value as ChatMode)}
      >
        {CHAT_MODES.map((m) => {
          // `claude` refuses Bypass in a process that was not launched with it.
          const locked = m === 'bypass' && chat.running && shownMode !== 'bypass';
          return (
            <option key={m} value={m} disabled={locked} title={locked ? t('claudeChat.mode.bypassLocked') : undefined}>
              {t(CHAT_MODE_LABEL_KEYS[m])}
            </option>
          );
        })}
      </Select>
    </>
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [boxWidth, setBoxWidth] = useState(() => (typeof window === 'undefined' ? Infinity : window.innerWidth));
  useEffect(() => {
    const root = rootRef.current;
    if (!narrow || root === null || typeof ResizeObserver === 'undefined') return;
    // 0 is no layout yet (a box not on screen): the window's width stands until there is one.
    const observer = new ResizeObserver(() => {
      const width = root.getBoundingClientRect().width;
      if (width > 0) setBoxWidth(width);
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [narrow]);
  const settingsRow = narrow && boxWidth >= SETTINGS_ROW_MIN_WIDTH;
  // The width grew to the row's (a turned phone): the sheet is not wanted any more (state set while rendering, not in an effect).
  if ((settingsRow || !narrow) && settingsOpen) setSettingsOpen(false);
  const settingsSheetOpen = narrow && !settingsRow && settingsOpen;
  // The sheet takes the focus on its first select and gives it back to the `Settings` button; not on the first render.
  const settingsRef = useRef<HTMLDivElement>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const settingsWasOpen = useRef(false);
  useEffect(() => {
    const was = settingsWasOpen.current;
    settingsWasOpen.current = settingsSheetOpen;
    if (was === settingsSheetOpen) return;
    if (settingsSheetOpen) settingsRef.current?.querySelector<HTMLElement>('select')?.focus({ preventScroll: true });
    else settingsButtonRef.current?.focus({ preventScroll: true });
  }, [settingsSheetOpen]);

  return (
    <div ref={rootRef} className={styles.composer} data-chat-composer="" {...(voiceActive ? { [VOICE_ACTIVE_ATTR]: '' } : {})}>
      {popup === 'loading' && (
        <div className={styles.commandList} role="status">
          <div className={styles.commandLoading}>{t('claudeChat.commands.loading')}</div>
        </div>
      )}
      {popup === 'list' && (
        // The mousedown stays off the box's focus: a click takes the row and the caret stays in the text (§73).
        <div ref={listRef} id={listId} className={styles.commandList} role="listbox" aria-label={t('claudeChat.commands.label')} onMouseDown={(e) => e.preventDefault()}>
          {matches.map((m, i) => {
            const desc = splitDescription(m.command.description);
            return (
              <div key={m.command.name} id={optionId(i)} role="option" aria-selected={i === active} className={styles.commandRow} onClick={() => accept(i)}>
                <span className={styles.commandName}>/{m.command.name}</span>
                {m.alias !== null && <span className={styles.commandMuted}>{t('claudeChat.commands.alias', { alias: m.alias })}</span>}
                {m.command.argument_hint !== '' && <span className={styles.commandMuted}>{m.command.argument_hint}</span>}
                {desc.text !== '' && <span className={`${styles.commandMuted} ${styles.commandDesc}`}>{desc.text}</span>}
                {desc.source !== '' && <span className={`${styles.commandMuted} ${styles.commandSource}`}>{desc.source}</span>}
              </div>
            );
          })}
        </div>
      )}
      <div ref={boxRef} className={styles.composerBox} data-asking={asking == null ? undefined : ''}>
        {asking}
        <AttachmentChips items={attachments.map(toView)} onRemove={remove} reading={reading > 0} />
        <p className={styles.attachNotice} role="status" data-ask-hide>
          {refusal !== null && refusalMessage(refusal, t)}
        </p>
        {voice.notice !== null && (
          <div className={styles.voiceNotice} role="status" data-ask-hide data-testid="voice-notice" data-tone={voice.notice.kind === 'modelReady' ? 'info' : undefined}>
            <span className={styles.voiceNoticeText}>{voiceNoticeText(voice.notice, t)}</span>
            <CloseButton size={16} onClick={voice.dismissNotice} />
          </div>
        )}
        {settingsRow && (
          <div className={styles.settingsRow} data-chat-settings-row>
            {renderSelects()}
          </div>
        )}
        <TextArea
          ref={inputRef}
          bare
          // The question's panel carries the mark while it shows: the places the focus goes back to find the one that can be seen.
          data-chat-input={asking == null ? '' : undefined}
          data-ask-hide
          className={styles.input}
          rows={2}
          value={text}
          aria-label={t('claudeChat.input.label')}
          placeholder={narrow ? t('claudeChat.input.placeholderNarrow') : cmdEnterOnly ? t('claudeChat.input.placeholderCmd', { key: sendKeyName }) : t('claudeChat.input.placeholder')}
          role="combobox"
          aria-multiline="true"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={popup === 'list'}
          aria-controls={popup === 'list' ? listId : undefined}
          aria-activedescendant={popup === 'list' ? optionId(active) : undefined}
          onChange={(e) => {
            if (recall !== null) {
              setRecall(null);
              setDismissed(false);
            }
            setText(e.target.value);
            // A whole text replaced by a `/` (select all, type) is a new start, whatever Esc closed before.
            if (e.target.value === '/') setDismissed(false);
            setCaret(e.target.selectionStart ?? e.target.value.length);
          }}
          onSelect={(e) => noteCaret(e.currentTarget)}
          // `select` alone is not heard for every move of the caret: the keys and the click say it too.
          onKeyUp={(e) => noteCaret(e.currentTarget)}
          onClick={(e) => noteCaret(e.currentTarget)}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={endComposition}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files);
            if (files.length === 0 || !canAttach) return;
            e.preventDefault();
            setRefusal(null);
            addFiles(files);
          }}
          onKeyDown={(e) => {
            const composing = e.nativeEvent.isComposing || e.keyCode === 229;
            if (popup !== null && !composing) {
              const bare = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
              if (e.key === 'Escape' && bare) {
                // Closes the completion only; the panel, the interrupt and the rest do not hear it.
                e.preventDefault();
                e.stopPropagation();
                setDismissed(true);
                return;
              }
              if (popup === 'list' && word !== null) {
                if (bare && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                  e.preventDefault();
                  const index = e.key === 'ArrowDown' ? Math.min(active + 1, matches.length - 1) : Math.max(active - 1, 0);
                  setPick({ query: word.query, index });
                  return;
                }
                if (bare && (e.key === 'Tab' || e.key === 'Enter')) {
                  // Enter takes the candidate in either send-key mode; it sends nothing while the list is open.
                  e.preventDefault();
                  accept(active);
                  return;
                }
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) setDismissed(true);
              }
            }
            if (!composing && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && goThroughHistory(e.currentTarget, e.key === 'ArrowUp')) {
              e.preventDefault();
              return;
            }
            if (isSendKey({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode }, cmdEnterOnly)) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className={styles.composerFoot}>
          {canAttach && (
            <>
              <IconButton label={t('claudeChat.attach.button')} data-ask-hide size={24} className={styles.footFixed} onClick={() => fileInput.current?.click()}>
                <PaperclipIcon size={16} />
              </IconButton>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                data-ask-hide
                data-chat-file-input
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = '';
                  setRefusal(null);
                  addFiles(files);
                }}
              />
            </>
          )}
          {canVoice && (
            <IconButton
              ref={micRef}
              label={t('voice.button')}
              title={
                voice.heldElsewhere
                  ? t('voice.button.heldElsewhere')
                  : voiceRecording
                    ? t('voice.button.stop', { key: VOICE_SHORTCUT_LABEL })
                    : t('voice.button.shortcut', { key: VOICE_SHORTCUT_LABEL })
              }
              size={24}
              className={styles.footFixed}
              data-ask-hide
              pressed={voiceRecording}
              aria-disabled={voiceBusy}
              aria-busy={voicePhase === 'starting'}
              onClick={voice.toggle}
            >
              <MicIcon size={16} />
            </IconButton>
          )}
          {voiceRecording && (
            <span className={styles.voiceStrip} data-testid="voice-recording" data-ask-hide>
              <span className={styles.voiceDot} aria-hidden="true" />
              <span className={styles.voiceMeter} aria-hidden="true">
                <span className={styles.voiceMeterFill} style={{ '--voice-level': voice.level } as CSSProperties} />
              </span>
              <span className={styles.voiceTime}>{clock(voice.elapsed)}</span>
              <span className={styles.voiceText}>· {t('voice.recording.hint')}</span>
            </span>
          )}
          {voicePhase === 'transcribing' && (
            <span className={styles.voiceStrip} data-testid="voice-transcribing" data-ask-hide>
              <RunSpinner size={12} />
              <span className={styles.voiceText}>{t('voice.transcribing')}</span>
              <Button
                variant="link"
                tone="neutral"
                size="sm"
                onClick={() => {
                  voice.cancelTranscribing();
                  // The button is gone with the wait: the focus goes back to the box instead of the page.
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >
                {t('common.cancel')}
              </Button>
            </span>
          )}
          {voicePhase === 'downloading' && (
            <span className={styles.voiceStrip} data-testid="voice-downloading" data-ask-hide>
              <RunSpinner size={12} />
              <span className={styles.voiceText} role="status">
                {t('voice.downloading', { percent: voice.model?.state === 'downloading' ? downloadPercent(voice.model) : 0 })}
              </span>
              <Button variant="link" tone="neutral" size="sm" onClick={voice.cancelDownload}>
                {t('common.cancel')}
              </Button>
            </span>
          )}
          <span className={styles.footSpacer} />
          {!narrow && renderSelects()}
          {narrow && !settingsRow && (
            <button ref={settingsButtonRef} type="button" className={styles.settingsButton} aria-haspopup="dialog" aria-expanded={settingsOpen} data-ask-hide onClick={() => setSettingsOpen(true)}>
              {t('claudeChat.settings')}
            </button>
          )}
          {!narrow && (
          <span style={{ display: 'contents' }} data-ask-hide>
            <Select
              size="sm"
              variant="bare"
              displayLabel={savedCmdEnterOnly ? t('claudeChat.input.cmdEnter', { key: sendKeyName }) : t('claudeChat.input.enter')}
              className={styles.sendKeySelect}
              value={savedCmdEnterOnly ? 'cmd' : 'enter'}
              aria-label={t('claudeChat.sendKey')}
              title={t('claudeChat.sendKey')}
              onChange={(e) => setCmdEnterOnly(e.target.value === 'cmd')}
            >
              <option value="enter">{t('claudeChat.input.enter')}</option>
              <option value="cmd">{t('claudeChat.input.cmdEnter', { key: sendKeyName })}</option>
            </Select>
          </span>
          )}
          {busy ? (
            <button
              type="button"
              className={`${styles.roundButton} ${styles.stopButton}`}
              aria-label={t('claudeChat.interrupt')}
              title={`${t('claudeChat.working')}\n${t('claudeChat.interruptTitle')}`}
              onClick={onInterrupt}
            >
              <StopIcon size={12} />
            </button>
          ) : (
            <button
              type="button"
              className={`${styles.roundButton} ${styles.sendButton}`}
              aria-label={t('claudeChat.send')}
              aria-busy={reading > 0}
              data-ask-hide
              disabled={!ready || !canSend}
              onClick={submit}
            >
              <ArrowUpIcon size={16} />
            </button>
          )}
        </div>
      </div>
      {settingsSheetOpen && (
        <div className={styles.settingsBackdrop} onClick={() => setSettingsOpen(false)}>
          <div ref={settingsRef} className={styles.settingsSheet} role="dialog" aria-modal="true" aria-label={t('claudeChat.settings')} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => {
            if (e.key === 'Escape') setSettingsOpen(false);
            // The sheet is modal: Tab goes round inside it.
            if (e.key === 'Tab') {
              const items = [...e.currentTarget.querySelectorAll<HTMLElement>('select:not([disabled]), button')];
              const first = items[0];
              const last = items[items.length - 1];
              if (first === undefined || last === undefined) return;
              if (e.shiftKey && document.activeElement === first) {
                e.preventDefault();
                last.focus();
              } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
              }
            }
          }}>
            <div className={styles.settingsSheetHead}>
              <span className={styles.settingsSheetTitle}>{t('claudeChat.settings')}</span>
              <button type="button" className={styles.settingsClose} aria-label={t('common.close')} onClick={() => setSettingsOpen(false)}>
                <span aria-hidden="true">×</span>
              </button>
            </div>
            {renderSelects()}
          </div>
        </div>
      )}
      {voicePhase === 'consent' && <VoiceModelDialog status={voice.model} onAccept={voice.accept} onCancel={voice.decline} />}
    </div>
  );
}
