import { useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { chatResumesKey, chatResumesQueryOptions, postChatResumes } from '../../api/chatResumes';
import type { ChatResumesResponse } from '../../api/chatResumes';
import { useT } from '../../i18n';
import { isApp } from '../../lib/tauri';
import { QuitResumeDialog } from './QuitResumeDialog';

/**
 * Mounted inside `ConsentGate` (so only after the agreement, docs/design.md §22), next to `App`: reads
 * `GET /api/chat-resumes` once and, when a Quit left chats to resume, asks over whichever screen is up
 * (§67 「Quit のあとの再開」). Only the app reads it: a plain `serpiffd serve` has no Quit marks (the server
 * answers an empty list), and a failed read shows nothing.
 */
export function QuitResume() {
  const t = useT();
  const qc = useQueryClient();
  const app = isApp();
  const query = useQuery({ ...chatResumesQueryOptions(), enabled: app });
  // A synchronous mark against a double press before the pending state is drawn (like `PrActionDialog`, §68).
  const sent = useRef(false);
  const answer = useMutation({
    mutationFn: (resume: number[]) => postChatResumes(resume),
    // The server answers at once and resumes in the background: nothing is invalidated here. The state is carried
    // by Develop's 2-second poll of `developStatus` and by the open chat's WebSocket (Review's panel).
    onSuccess: () => qc.setQueryData<ChatResumesResponse>(chatResumesKey, { chats: [] }),
    onError: () => {
      sent.current = false;
    },
  });

  const chats = query.data?.chats ?? [];
  if (!app || chats.length === 0) return null;
  const error = answer.error
    ? answer.error instanceof ApiError
      ? t('quitResume.error', { message: answer.error.message })
      : t('quitResume.errorPlain')
    : null;
  return (
    <QuitResumeDialog
      chats={chats}
      busy={answer.isPending}
      error={error}
      onAnswer={(resume) => {
        if (sent.current) return;
        sent.current = true;
        answer.mutate(resume);
      }}
    />
  );
}
