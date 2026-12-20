import type { SuggestionModel } from '../../api/types';
import { useT } from '../../i18n';
import { MODEL_CHOICES } from '../../lib/questions';
import { MODEL_LABEL } from '../../lib/suggestions';
import { Select } from '../Field/Select';

interface Props {
  value: SuggestionModel;
  onChange: (model: SuggestionModel) => void;
  disabled?: boolean;
}

/** The model picker next to Ask (Issue #774, docs/design.md §41): Opus
 * (default) or Sonnet, the same two choices the Suggestions dialog offers. */
export function QuestionModelSelect({ value, onChange, disabled }: Props) {
  const t = useT();
  return (
    <Select
      size="sm"
      value={value}
      disabled={disabled}
      aria-label={t('common.model')}
      title={t('common.model')}
      onChange={(e) => onChange(e.target.value as SuggestionModel)}
    >
      {MODEL_CHOICES.map((m) => (
        <option key={m} value={m}>
          {MODEL_LABEL[m]}
        </option>
      ))}
    </Select>
  );
}
