; NSIS installer hooks for Knightmare.
;
; Tauri's shortcut helpers migrate shortcuts from the previously installed
; main binary name *before* they check whether this installer is an update.
; When the binary name has not changed, that migration branch re-saves the
; existing desktop and Start Menu .lnk files even though their targets are
; already correct. Re-saving a desktop shortcut can make Windows treat it as
; replaced/moved, and an update should never touch user shortcuts it does not
; need to change.
;
; Clear the saved binary name for this installer pass when it already matches
; the binary being installed. `ReadRegStr $OldMainBinaryName` in Section
; Install then sees an empty name, so the migration branch is skipped; the
; update guard in CreateOrUpdate{Desktop,StartMenu}Shortcut leaves both
; shortcuts untouched, and Section Install writes the same MainBinaryName
; value back for the next update. A real binary-name migration, or a WiX
; migration (which must recreate shortcuts after uninstalling the MSI), is
; left on the normal path.
!macro NSIS_HOOK_PREINSTALL
  ${If} $UpdateMode = 1
  ${AndIf} $WixUninstallKey == ""
    Push $0
    ReadRegStr $0 SHCTX "${UNINSTKEY}" "MainBinaryName"
    ${If} $0 == "${MAINBINARYNAME}.exe"
      DeleteRegValue SHCTX "${UNINSTKEY}" "MainBinaryName"
    ${EndIf}
    Pop $0
  ${EndIf}
!macroend
