import { useT } from '../../i18n';
import type { AttachmentView } from '../../lib/chatAttachments';
import { formatBytes } from '../../lib/bytes';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { IconButton } from '../IconButton/IconButton';
import { CloseIcon } from '../Icons/CloseIcon';
import { FilesIcon } from '../Icons/FilesIcon';
import { ImageIcon } from '../Icons/ImageIcon';
import styles from './ClaudeChat.module.css';

interface Props {
  items: readonly AttachmentView[];
  /** The composer's row has the remove button; a bubble does not. */
  onRemove?: (index: number) => void;
  /** Files are being read: a chip with a spinner stands for them. */
  reading?: boolean;
}

/**
 * The attachments of a message (docs/design.md §63 "画面"): an image with a thumbnail is its 40px
 * square; anything else is an icon, the name and the size. An image from the history has neither
 * thumbnail nor name: the image icon and "Image".
 */
export function AttachmentChips({ items, onRemove, reading = false }: Props) {
  const t = useT();
  if (items.length === 0 && !reading) return null;
  return (
    <div className={styles.attachments} data-chat-attachments>
      {items.map((a, i) => {
        const name = a.name ?? t(a.kind === 'image' ? 'claudeChat.attach.image' : 'claudeChat.attach.file');
        const thumb = a.kind === 'image' && a.thumbnail !== null;
        return (
          <span key={i} className={thumb ? `${styles.chip} ${styles.chipThumb}` : styles.chip} title={name} data-attachment={a.kind}>
            {thumb ? (
              <img className={styles.thumb} src={a.thumbnail ?? undefined} alt={name} />
            ) : (
              <>
                {a.kind === 'image' ? <ImageIcon size={14} /> : <FilesIcon size={14} />}
                <span className={styles.chipName}>{name}</span>
                {a.size !== null && <span className={styles.chipSize}>{formatBytes(a.size)}</span>}
              </>
            )}
            {onRemove !== undefined && (
              <IconButton
                className={styles.chipRemove}
                size={16}
                label={t('claudeChat.attach.remove', { name })}
                onClick={() => onRemove(i)}
              >
                <CloseIcon size={8} />
              </IconButton>
            )}
          </span>
        );
      })}
      {reading && (
        <span className={styles.chip} data-attachment-reading>
          <RunSpinner />
          <span className={styles.chipName}>{t('claudeChat.attach.reading')}</span>
        </span>
      )}
    </div>
  );
}
