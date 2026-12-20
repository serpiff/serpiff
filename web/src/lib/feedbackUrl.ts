// The URL the feedback button opens (Issue #1476, docs/design.md §13「レールと 1 区画ずつの表示」): GitHub's new-issue page for
// one of the two issue forms of `serpiff/serpiff` (`site/ISSUE_TEMPLATE/`), with the form's `version`, `os` and `launch`
// inputs filled in. Only those three are ever prefilled: never logs, repository names or paths.

export type FeedbackKind = 'bug' | 'feature';

const NEW_ISSUE_URL = 'https://github.com/serpiff/serpiff/issues/new';

const TEMPLATES: Record<FeedbackKind, string> = {
  bug: 'bug_report.yml',
  feature: 'feature_request.yml',
};

export interface FeedbackInfo {
  /** serpiff's version; left out when unknown (`GET /api/about` not read yet, or failed). */
  version?: string | null;
  /** The OS version (macOS or Windows); left out when unknown. */
  os?: string | null;
  /** Whether serpiff runs as the app (`launch=app`) or as `serpiffd serve`. */
  app: boolean;
}

export function feedbackUrl(kind: FeedbackKind, { version, os, app }: FeedbackInfo): string {
  const params = new URLSearchParams({ template: TEMPLATES[kind] });
  if (version) params.set('version', version);
  if (os) params.set('os', os);
  params.set('launch', app ? 'app' : 'serpiffd serve');
  return `${NEW_ISSUE_URL}?${params.toString()}`;
}
