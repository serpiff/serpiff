; NSIS hooks for the Windows installer (bundle.windows.nsis.installerHooks in
; tauri.windows.conf.json; docs/design.md section 109, "Distribution").
;
; `serp` (the CLI) is bundled as an externalBin, so it sits next to serpiff.exe in
; $INSTDIR. The installer adds $INSTDIR to the user's PATH (HKCU\Environment, no
; administrator rights) and the uninstaller takes it out again.
;
; Plain NSIS only: Tauri's NSIS has no EnVar plugin (only nsis_tauri_utils).
; - Idempotent: an entry already on PATH (compared without regard to case) is not
;   added twice, so an update (the installer re-run silently over the old install,
;   without uninstalling) leaves PATH as it was.
; - The value is written as REG_EXPAND_SZ so %VAR% entries keep working.
; - NSIS strings are 1024 characters long by default. If the PATH plus the new entry
;   would not fit, PATH is left untouched (a truncated write would damage it).
; - WM_SETTINGCHANGE ("Environment") tells running programs (Explorer, so new
;   terminals) to read the environment again.

!define SERPIFF_ENV_KEY "Environment"
!define SERPIFF_PATH_LIMIT 1000

; $3 = a PATH entry; on return the same entry without surrounding double quotes and
; without one trailing backslash, for comparing. Only $3 changes.
!macro SERPIFF_DEFINE_NORM PREFIX
Function ${PREFIX}SerpiffNorm
  Push $4
  StrCpy $4 $3 1
  StrCmp $4 '"' 0 +2
    StrCpy $3 $3 "" 1
  StrCpy $4 $3 1 -1
  StrCmp $4 '"' 0 +2
    StrCpy $3 $3 -1
  StrCpy $4 $3 1 -1
  StrCmp $4 "\" 0 +2
    StrCpy $3 $3 -1
  Pop $4
FunctionEnd
!macroend
!insertmacro SERPIFF_DEFINE_NORM ""
!insertmacro SERPIFF_DEFINE_NORM "un."

; $0 = the directory to add. Uses $1-$4 (saved and restored).
Function SerpiffPathAdd
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4

  ; ReadRegStr returns "" and sets the error flag when the value does not exist or
  ; does not fit in an NSIS string (it never returns a cut-off value).
  ClearErrors
  ReadRegStr $1 HKCU "${SERPIFF_ENV_KEY}" "Path"
  IfErrors serpiff_add_read_failed
  StrCmp $1 "" serpiff_add_write_only

  ; Split on ";" and compare each entry with $0.
  StrCpy $2 0
  StrCpy $3 ""
  serpiff_add_loop:
    StrCpy $4 $1 1 $2
    StrCmp $4 "" serpiff_add_last
    StrCmp $4 ";" serpiff_add_entry_end
    StrCpy $3 "$3$4"
    IntOp $2 $2 + 1
    Goto serpiff_add_loop
  serpiff_add_entry_end:
    Call SerpiffNorm
    StrCmp $3 $0 serpiff_add_done
    StrCpy $3 ""
    IntOp $2 $2 + 1
    Goto serpiff_add_loop
  serpiff_add_last:
    Call SerpiffNorm
    StrCmp $3 $0 serpiff_add_done

  ; Not on PATH yet: append (keep the existing value as it is).
  StrLen $2 $1
  StrLen $3 $0
  IntOp $2 $2 + $3
  IntOp $2 $2 + 1
  IntCmp $2 ${SERPIFF_PATH_LIMIT} serpiff_add_append serpiff_add_append serpiff_add_too_long
  serpiff_add_append:
    StrCpy $4 $1 1 -1
    StrCmp $4 ";" 0 +3
      StrCpy $1 "$1$0"
      Goto serpiff_add_write
    StrCpy $1 "$1;$0"
    Goto serpiff_add_write

  ; The read failed: if there is no Path value at all, write a new one; if there is
  ; one that could not be read (too long, or not a string), do not touch it.
  ; EnumRegValue gives "" without the error flag once the values run out, and ""
  ; with the error flag when the key cannot be read: either way there is no Path.
  serpiff_add_read_failed:
    StrCpy $2 0
  serpiff_add_enum:
    ClearErrors
    EnumRegValue $3 HKCU "${SERPIFF_ENV_KEY}" $2
    IfErrors serpiff_add_write_only
    StrCmp $3 "" serpiff_add_write_only
    StrCmp $3 "Path" serpiff_add_unreadable
    IntOp $2 $2 + 1
    Goto serpiff_add_enum
  serpiff_add_unreadable:
    DetailPrint "PATH could not be read (too long?); $0 not added"
    Goto serpiff_add_done

  serpiff_add_write_only:
    StrCpy $1 $0
  serpiff_add_write:
    WriteRegExpandStr HKCU "${SERPIFF_ENV_KEY}" "Path" $1
    SendMessage 0xFFFF 0x001A 0 "STR:Environment" /TIMEOUT=5000
    Goto serpiff_add_done

  serpiff_add_too_long:
    DetailPrint "PATH is too long to add $0 safely; left unchanged"

  serpiff_add_done:
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; $0 = the directory to remove. Uses $1-$6 (saved and restored).
Function un.SerpiffPathRemove
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6

  ; An unreadable Path (error flag: missing, too long, not a string) is left alone.
  ClearErrors
  ReadRegStr $1 HKCU "${SERPIFF_ENV_KEY}" "Path"
  IfErrors serpiff_rm_skip
  StrCmp $1 "" serpiff_rm_done

  ; $2 index, $3 current entry, $5 the rebuilt value, $6 1 if something was removed.
  StrCpy $2 0
  StrCpy $3 ""
  StrCpy $5 ""
  StrCpy $6 0
  serpiff_rm_loop:
    StrCpy $4 $1 1 $2
    StrCmp $4 "" serpiff_rm_last
    StrCmp $4 ";" serpiff_rm_entry_end
    StrCpy $3 "$3$4"
    IntOp $2 $2 + 1
    Goto serpiff_rm_loop
  serpiff_rm_entry_end:
    Call un.SerpiffPathKeep
    IntOp $2 $2 + 1
    Goto serpiff_rm_loop
  serpiff_rm_last:
    Call un.SerpiffPathKeep
    StrCmp $6 1 0 serpiff_rm_done
    WriteRegExpandStr HKCU "${SERPIFF_ENV_KEY}" "Path" $5
    SendMessage 0xFFFF 0x001A 0 "STR:Environment" /TIMEOUT=5000

  Goto serpiff_rm_done
  serpiff_rm_skip:
    DetailPrint "PATH could not be read; $0 not removed"
  serpiff_rm_done:
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; Shares the registers of un.SerpiffPathRemove: $0 the directory, $4 scratch, $3 the entry just
; read, $5 the rebuilt value, $6 the removed flag. Appends $3 to $5 unless it is $0.
; Empty entries are dropped. Resets $3.
Function un.SerpiffPathKeep
  StrCmp $3 "" serpiff_keep_done
  Push $3
  Call un.SerpiffNorm
  StrCpy $4 $3
  Pop $3
  StrCmp $4 $0 serpiff_keep_drop
  StrCmp $5 "" 0 +3
    StrCpy $5 $3
    Goto serpiff_keep_done
  StrCpy $5 "$5;$3"
  Goto serpiff_keep_done
  serpiff_keep_drop:
    StrCpy $6 1
  serpiff_keep_done:
  StrCpy $3 ""
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  Push "$INSTDIR"
  Call SerpiffPathAdd
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Push "$INSTDIR"
  Call un.SerpiffPathRemove
!macroend
