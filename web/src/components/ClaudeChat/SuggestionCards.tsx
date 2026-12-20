import { useState } from 'react';

import { useBotLookAround, useDismissSuggestion } from '../../api/queries';
import { useT } from '../../i18n';
import { isBotGone } from '../../lib/bots';
import type { Suggestion } from '../../lib/lookAround';
import { Button } from '../Button/Button';
import styles from './ClaudeChat.module.css';

/** What a bot's chat gives the cards of a look around's suggestions (docs/design.md §84). */
export interface SuggestionsContext {
  botId: number;
  /** The message box has text: "Ask" asks before replacing it. */
  boxFilled: boolean;
  /** Puts the text in the message box (it is not sent). */
  onAsk: (ask: string) => void;
}

/** The same suggestion by its text (the timeline is grouped again at every change, so the card objects are new each time). */
const same = (a: Suggestion, b: { title: string; ask: string }) => a.title === b.title && a.ask === b.ask;
/** A card as the display-only state names it: its place in the list and its text (two cards with the same title and ask but another why are two cards). */
export interface CardRef {
  index: number;
  card: Suggestion;
}
const sameCard = (a: Suggestion, b: Suggestion) => same(a, b) && a.why === b.why;
const is = (a: CardRef | null, index: number, card: Suggestion) => a !== null && a.index === index && sameCard(a.card, card);

export interface SuggestionCardsViewProps {
  cards: readonly Suggestion[];
  /** Whether a card is dismissed (the server has it, or it was just dismissed here). */
  isDismissed: (card: Suggestion) => boolean;
  /** The card being dismissed now. */
  dismissing: CardRef | null;
  /** The line for the last dismissal that failed, with the card it was for. */
  error: { ref: CardRef; text: string } | null;
  /** The card asked for and put in the box. */
  asked: CardRef | null;
  /** The card whose "Ask" waits for the answer to replacing the box's text. */
  confirming: CardRef | null;
  /** Without it the cards have no buttons. */
  actionable: boolean;
  onDismiss: (ref: CardRef) => void;
  onAsk: (ref: CardRef) => void;
  onConfirm: (ref: CardRef) => void;
  onCancel: () => void;
}

/** The suggestions of a look around as cards: title, why, and Dismiss / Ask. The text is the bot's own, so it is drawn as plain text. */
export function SuggestionCardsView(p: SuggestionCardsViewProps) {
  const t = useT();
  return (
    <div className={styles.suggestions} role="group" aria-label={t('suggest.heading')} data-chat-suggestions>
      {p.cards.map((card, i) => {
        const dismissed = p.isDismissed(card);
        const busy = is(p.dismissing, i, card);
        const ref = { index: i, card };
        return (
          <div key={i} className={dismissed ? `${styles.suggestion} ${styles.suggestionDismissed}` : styles.suggestion} role="group" aria-label={card.title} data-chat-suggestion={dismissed ? 'dismissed' : 'open'}>
            <div className={styles.suggestionTitle}>{card.title}</div>
            {card.why !== '' && <div className={styles.suggestionWhy}>{t('suggest.why', { why: card.why })}</div>}
            {dismissed ? (
              <div className={styles.suggestionNote} role="status" data-suggestion-dismissed>
                {t('suggest.dismissed')}
              </div>
            ) : (
              p.actionable && (
                <>
                  {p.error !== null && is(p.error.ref, i, card) && (
                    <div className={styles.suggestionError} role="alert" data-suggestion-error>
                      {p.error.text}
                    </div>
                  )}
                  {is(p.asked, i, card) && !is(p.confirming, i, card) && (
                    <div className={styles.suggestionNote} role="status" data-suggestion-asked>
                      {t('suggest.asked')}
                    </div>
                  )}
                  {is(p.confirming, i, card) ? (
                    <div className={styles.suggestionActions} role="group" aria-label={t('suggest.replace')} data-suggestion-replace>
                      <span className={styles.suggestionNote}>{t('suggest.replace')}</span>
                      <Button size="xs" variant="primary" onClick={() => p.onConfirm(ref)}>
                        {t('suggest.replace.yes')}
                      </Button>
                      <Button size="xs" autoFocus onClick={p.onCancel}>
                        {t('common.cancel')}
                      </Button>
                    </div>
                  ) : (
                    <div className={styles.suggestionActions}>
                      <Button size="xs" disabled={busy} busy={busy} data-suggestion-dismiss onClick={() => p.onDismiss(ref)}>
                        {t('suggest.dismiss')}
                      </Button>
                      <Button size="xs" variant="primary" disabled={busy} data-suggestion-ask onClick={() => p.onAsk(ref)}>
                        {t('suggest.ask')}
                      </Button>
                    </div>
                  )}
                </>
              )
            )}
          </div>
        );
      })}
    </div>
  );
}

/** The cards of a bot's chat: dismissed ones are those the server has (read once, so they survive a restart and a re-read of the transcript) and those dismissed here. */
function ConnectedCards({ cards, context }: { cards: readonly Suggestion[]; context: SuggestionsContext }) {
  const t = useT();
  const look = useBotLookAround(context.botId, false);
  const dismiss = useDismissSuggestion(context.botId);
  const [done, setDone] = useState<readonly Suggestion[]>([]);
  const [dismissing, setDismissing] = useState<CardRef | null>(null);
  const [error, setError] = useState<{ ref: CardRef; text: string } | null>(null);
  const [asked, setAsked] = useState<CardRef | null>(null);
  const [confirming, setConfirming] = useState<CardRef | null>(null);
  const put = (ref: CardRef) => {
    context.onAsk(ref.card.ask);
    setAsked(ref);
    setConfirming(null);
  };
  return (
    <SuggestionCardsView
      cards={cards}
      isDismissed={(c) => done.some((d) => same(c, d)) || (look.data?.dismissed ?? []).some((d) => same(c, d))}
      dismissing={dismissing}
      error={error}
      asked={asked}
      confirming={confirming}
      actionable
      onDismiss={(ref) => {
        setError(null);
        setDismissing(ref);
        dismiss.mutate(
          { title: ref.card.title, ask: ref.card.ask },
          {
            onSuccess: () => setDone((d) => [...d, ref.card]),
            onError: (err) => setError({ ref, text: isBotGone(err) ? t('suggest.gone') : t('suggest.dismissFailed', { message: err instanceof Error ? err.message : '' }) }),
            onSettled: () => setDismissing(null),
          },
        );
      }}
      onAsk={(ref) => (context.boxFilled ? setConfirming(ref) : put(ref))}
      onConfirm={put}
      onCancel={() => setConfirming(null)}
    />
  );
}

/** The cards of one look around's suggestions; without a bot's context they are only shown. */
export function SuggestionCards({ cards, context }: { cards: readonly Suggestion[]; context: SuggestionsContext | undefined }) {
  if (context === undefined) {
    return <SuggestionCardsView cards={cards} isDismissed={() => false} dismissing={null} error={null} asked={null} confirming={null} actionable={false} onDismiss={() => {}} onAsk={() => {}} onConfirm={() => {}} onCancel={() => {}} />;
  }
  return <ConnectedCards cards={cards} context={context} />;
}
