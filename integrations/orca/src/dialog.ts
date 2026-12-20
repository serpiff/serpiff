// The macOS dialog that shows a failure or a notice. Orca drops the string a command returns and turns every thrown
// error into a fixed sentence (when it runs from the command palette or the status bar), so the reason is shown by
// `/usr/bin/osascript`. The script is a fixed string: the title, the text and the command to copy are passed as
// arguments, so nothing in them is ever read as AppleScript.

export const OSASCRIPT = '/usr/bin/osascript'
/** The dialog closes itself after this long (`giving up after`), so one that nobody answers does not stay forever. */
export const DIALOG_GIVE_UP_SECONDS = 300
export const COPY_BUTTON = 'Copy install command'

export type DialogSpec = {
  title: string
  message: string
  /** When set, a `Copy install command` button puts this on the clipboard (only when pressed). Never run. */
  copy?: string
}

const SCRIPT = [
  'on run argv',
  'activate',
  'if (count of argv) > 2 then',
  `set r to display dialog (item 2 of argv) with title (item 1 of argv) buttons {"${COPY_BUTTON}", "OK"} default button "OK" with icon caution giving up after ${DIALOG_GIVE_UP_SECONDS}`,
  `if (button returned of r) is "${COPY_BUTTON}" then set the clipboard to (item 3 of argv)`,
  'else',
  `display dialog (item 2 of argv) with title (item 1 of argv) buttons {"OK"} default button "OK" with icon caution giving up after ${DIALOG_GIVE_UP_SECONDS}`,
  'end if',
  'end run',
]

/** The arguments of osascript. `--` ends its options, so a text that starts with `-` is still an argument. */
export function dialogArgs(spec: DialogSpec): string[] {
  return [...SCRIPT.flatMap((line) => ['-e', line]), '--', spec.title, spec.message, ...(spec.copy === undefined ? [] : [spec.copy])]
}
