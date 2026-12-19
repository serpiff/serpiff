import { useT } from '../../i18n';
import type { VoiceModelStatus } from '../../api/voice';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import styles from './VoiceModelDialog.module.css';

interface Props {
  /** The model's state: `failed` tells what went wrong the last time. */
  status: VoiceModelStatus | null;
  onAccept: () => void;
  onCancel: () => void;
}

/**
 * The question before the voice input's model is fetched (docs/design.md §82 「モデル」, §48): about 870MB are downloaded once,
 * only after the reader agrees. The speech stays on this machine; only the model comes from the network.
 */
export function VoiceModelDialog({ status, onAccept, onCancel }: Props) {
  const t = useT();
  return (
    <Dialog title={t('voice.consent.title')} size="sm" onClose={onCancel}>
      <div className={styles.body}>
        <p className={styles.text}>{t('voice.consent.body')}</p>
        {/* From the state read before the dialog opened: the server's own name for the model. */}
        {status !== null && status.model !== '' && <p className={styles.text}>{t('voice.consent.model', { model: status.model })}</p>}
        {status?.state === 'failed' && (
          <p className={styles.warn} role="status">
            {t('voice.consent.failedBefore', { message: status.error })}
          </p>
        )}
        <ButtonRow>
          <Button onClick={onCancel}>{t('common.cancel')}</Button>
          <Button variant="primary" onClick={onAccept}>
            {t('voice.consent.accept')}
          </Button>
        </ButtonRow>
      </div>
    </Dialog>
  );
}
