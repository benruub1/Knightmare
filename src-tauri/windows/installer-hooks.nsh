; NSIS installer hooks for Knightmare.
;
; Tauri's shortcut helpers migrate shortcuts from the previously installed
; main binary name *before* they check whether this installer is an update.
; That migration branch re-saves the desktop and Start Menu .lnk files, and a
; re-saved desktop shortcut can make Windows treat it as replaced/moved (a
; recreated icon takes the first free grid slot, e.g. right below the Recycle
; Bin). An update should never touch user shortcuts it does not need to change.
;
; The saved MainBinaryName decides whether the migration branch runs:
; `ReadRegStr $OldMainBinaryName` in Section Install. Our preinstall hook clears
; that value for this installer pass when no migration is actually needed, so
; the branch is skipped; Section Install writes the same value back for the
; next update. "No migration needed" means every existing shortcut (desktop
; and Start Menu, when present) already targets the binary being installed, or
; the saved name already equals the current binary name. A real binary-name
; migration, or a WiX migration (which must recreate shortcuts after
; uninstalling the MSI), is left on the normal path.
;
; `IsShortcutTarget` is defined by Tauri's shell.nsh before Section Install
; expands this hook, and it clobbers $0-$3, hence the save/restore around it.
!macro NSIS_HOOK_PREINSTALL
  ${If} $UpdateMode = 1
  ${AndIf} $WixUninstallKey == ""
    Push $0
    Push $1
    Push $2
    Push $3
    Push $R0
    ; $R0 = 1 while every existing shortcut already targets this binary.
    StrCpy $R0 1
    ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
      !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      Pop $1
      ${If} $1 = 0
        StrCpy $R0 0
      ${EndIf}
    ${EndIf}
    ${If} ${FileExists} "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      Pop $1
      ${If} $1 = 0
        StrCpy $R0 0
      ${EndIf}
    ${EndIf}
    ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      Pop $1
      ${If} $1 = 0
        StrCpy $R0 0
      ${EndIf}
    ${EndIf}
    ${If} $R0 = 1
      DeleteRegValue SHCTX "${UNINSTKEY}" "MainBinaryName"
    ${Else}
      ReadRegStr $1 SHCTX "${UNINSTKEY}" "MainBinaryName"
      ${If} $1 == "${MAINBINARYNAME}.exe"
        DeleteRegValue SHCTX "${UNINSTKEY}" "MainBinaryName"
      ${EndIf}
    ${EndIf}
    Pop $R0
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend
