// `GET` / `POST /api/chat-resumes` (docs/design.md §67 「Quit のあとの再開」): the chats a Quit interrupted.

import { queryOptions } from '@tanstack/react-query';

import { isRemoteForbidden } from '../lib/remoteAccess';
import { apiGet, apiPost } from './client';

/** What the chat was doing when the app quit. */
export type ChatResumeState = 'answering' | 'permission' | 'tasks';

export interface ChatResume {
  chat_id: number;
  /** `null` for a bot's chat. */
  session_id: number | null;
  /** The chat's bot (§76); `null` for a session's chat. */
  bot_id: number | null;
  /** `owner/name`; empty for a bot. */
  repo: string;
  /** The name the session list shows; a bot's display name. */
  session_name: string;
  /** `null` for a chat with no title yet. */
  title: string | null;
  state: ChatResumeState;
  /** RFC 3339, when the app stopped it. */
  created_at: string;
}

export interface ChatResumesResponse {
  chats: ChatResume[];
}

export const chatResumesKey = ['chat-resumes'] as const;

/** Read once when the web loads; the dialog's answer replaces it with an empty list. A failure (403, the network) shows nothing. */
export function chatResumesQueryOptions() {
  return queryOptions({
    queryKey: chatResumesKey,
    queryFn: async ({ signal }) => {
      try {
        return await apiGet<ChatResumesResponse>('/api/chat-resumes', signal);
      } catch (e) {
        // Not served to a phone (docs/design.md §91): nothing to resume there, nothing to say.
        if (!isRemoteForbidden(e)) console.warn('GET /api/chat-resumes failed', e);
        throw e;
      }
    },
    retry: false,
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** `POST /api/chat-resumes`: clears every Quit mark and resumes the chosen chats in the background (an empty list resumes none). */
export function postChatResumes(resume: number[]): Promise<{ resuming: number[] }> {
  return apiPost<{ resuming: number[] }>('/api/chat-resumes', { resume });
}
