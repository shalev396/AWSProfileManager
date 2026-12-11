; Installer hooks (bundle.windows.nsis.installerHooks): move users of the Electron build (1.x)
; to this version. Included by Tauri's installer.nsi, which already provides LogicLib,
; FileFunc (GetParent, GetOptions), StrFunc (StrLoc) and nsis_tauri_utils.
;
; PREINSTALL, before any file or shortcut of this version is written:
;   1. close the 1.x app ("AWS Profile Manager.exe"; this version's exe has another name);
;   2. remove the 1.x start-at-login entry and remember that it existed;
;   3. run the 1.x (electron-builder) uninstaller silently. It keeps the app data (the 1.x
;      build does not set deleteAppDataOnUninstall and we do not pass --delete-app-data), and it
;      removes its own shortcuts, which have the same names as ours; that is why this runs
;      before ours are created and not after.
; POSTINSTALL:
;   4. if 1.x started at login, register this version the same way right away (an update from
;      1.x may finish without starting the app), and leave a marker so the app records it;
;   5. when started by the 1.x auto-updater (electron-updater passes --updated, plus /S and
;      --force-run depending on how it installs), start the app again like electron-builder's
;      installer does.
; The 1.x data itself is copied by the app on its first start (src/migrate.rs).

!define APM_ELECTRON_EXE "AWS Profile Manager.exe"
!define APM_ELECTRON_UNINSTALLER "Uninstall AWS Profile Manager.exe"
!define APM_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define APM_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define APM_STARTUP_APPROVED_KEY "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"

Var ApmHadElectronAutostart
Var ApmIdx
Var ApmKey
Var ApmStr
Var ApmPos
Var ApmPath
Var ApmArgs
Var ApmDir
Var ApmRc

; Electron's app.setLoginItemSettings() writes a Run value named after the AppUserModelId:
; 1.x set it to "com.shalev.aws-profile-manager"; Electron's default is "electron.app.<name>".
!macro APM_REMOVE_ELECTRON_RUN_VALUE NAME
  ClearErrors
  ReadRegStr $ApmStr HKCU "${APM_RUN_KEY}" "${NAME}"
  ${IfNot} ${Errors}
    StrCpy $ApmHadElectronAutostart 1
    DeleteRegValue HKCU "${APM_RUN_KEY}" "${NAME}"
    DeleteRegValue HKCU "${APM_STARTUP_APPROVED_KEY}" "${NAME}"
    DetailPrint "Removed the 1.x start-at-login entry ${NAME}"
  ${EndIf}
!macroend

; Finds the electron-builder uninstall entry (UninstallString ends in the 1.x uninstaller,
; DisplayName starts with the product name) under ROOT and runs it silently.
!macro APM_UNINSTALL_ELECTRON ROOT
  StrCpy $ApmIdx 0
  ${Do}
    ClearErrors
    EnumRegKey $ApmKey ${ROOT} "${APM_UNINSTALL_KEY}" $ApmIdx
    ${If} ${Errors}
    ${OrIf} $ApmKey == ""
      ${ExitDo}
    ${EndIf}
    IntOp $ApmIdx $ApmIdx + 1
    ReadRegStr $ApmStr ${ROOT} "${APM_UNINSTALL_KEY}\$ApmKey" "UninstallString"
    ${StrLoc} $ApmPos $ApmStr "${APM_ELECTRON_UNINSTALLER}" ">"
    ${If} $ApmPos == ""
      ${Continue}
    ${EndIf}
    ReadRegStr $ApmPath ${ROOT} "${APM_UNINSTALL_KEY}\$ApmKey" "DisplayName"
    ${StrLoc} $ApmPos $ApmPath "AWS Profile Manager" ">"
    ${If} $ApmPos != "0"
      ${Continue}
    ${EndIf}

    ; UninstallString is `"<dir>\Uninstall AWS Profile Manager.exe" /currentuser` (or /allusers).
    StrCpy $ApmArgs ""
    StrCpy $ApmPath $ApmStr 1
    ${If} $ApmPath == '"'
      StrCpy $ApmPath $ApmStr "" 1
      ${StrLoc} $ApmPos $ApmPath '"' ">"
      ${If} $ApmPos == ""
        ${Continue}
      ${EndIf}
      IntOp $ApmPos $ApmPos + 1
      StrCpy $ApmArgs $ApmPath "" $ApmPos
      IntOp $ApmPos $ApmPos - 1
      StrCpy $ApmPath $ApmPath $ApmPos
    ${Else}
      StrCpy $ApmPath $ApmStr
    ${EndIf}
    ${IfNot} ${FileExists} "$ApmPath"
      ${Continue}
    ${EndIf}
    ${GetParent} "$ApmPath" $ApmDir

    DetailPrint "Removing the previous version (1.x) of AWS Profile Manager; your profiles are kept"
    ; _?= runs the uninstaller in place and waits for it (it must be the last argument).
    ExecWait '"$ApmPath"$ApmArgs /S _?=$ApmDir' $ApmRc
    DetailPrint "1.x uninstaller exit code: $ApmRc"
    ; Run in place, the uninstaller cannot delete itself.
    Delete "$ApmPath"
    RMDir "$ApmDir"
    ${ExitDo}
  ${Loop}
!macroend

!macro NSIS_HOOK_PREINSTALL
  StrCpy $ApmHadElectronAutostart 0
  nsExec::Exec 'taskkill /F /T /IM "${APM_ELECTRON_EXE}"'
  Pop $ApmRc
  !insertmacro APM_REMOVE_ELECTRON_RUN_VALUE "com.shalev.aws-profile-manager"
  !insertmacro APM_REMOVE_ELECTRON_RUN_VALUE "electron.app.AWS Profile Manager"
  !insertmacro APM_UNINSTALL_ELECTRON HKCU
  !insertmacro APM_UNINSTALL_ELECTRON HKLM
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $ApmHadElectronAutostart = 1
    ; The value tauri-plugin-autostart writes (auto-launch: HKCU Run, named after the product,
    ; quoted exe path plus the --hidden argument from src/lib.rs).
    WriteRegStr HKCU "${APM_RUN_KEY}" "${PRODUCTNAME}" '"$INSTDIR\${MAINBINARYNAME}.exe" --hidden'
    ; Read by the app on start (ENABLE_AUTOSTART_MARKER in src/lib.rs): app data dir is
    ; %APPDATA%\<bundle identifier>.
    CreateDirectory "$APPDATA\${BUNDLEID}"
    FileOpen $ApmRc "$APPDATA\${BUNDLEID}\enable-autostart" w
    FileClose $ApmRc
  ${EndIf}

  ; electron-updater: quitAndInstall() runs the installer with --updated (this wizard's finish
  ; page then offers to start the app); "install on quit" adds /S; --force-run asks for a
  ; restart. Mirror electron-builder: start the app after a silent update only with --force-run.
  ${If} ${Silent}
    ClearErrors
    ${GetOptions} $CMDLINE "--force-run" $ApmArgs
    ${IfNot} ${Errors}
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
    ${EndIf}
  ${EndIf}
!macroend
