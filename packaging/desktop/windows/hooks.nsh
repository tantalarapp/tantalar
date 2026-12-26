; An update or removal must first stop the running server: Windows does not
; replace a program that is in use. The server stops by itself, and saves its
; work, when the app is gone.
!macro STOP_TANTALAR
  nsExec::Exec 'taskkill /F /IM Tantalar.exe'
  Pop $0
  StrCpy $1 0
  ${DoWhile} ${FileExists} "$INSTDIR\server\runtime\node.exe"
    ClearErrors
    FileOpen $0 "$INSTDIR\server\runtime\node.exe" a
    ${IfNot} ${Errors}
      FileClose $0
      ${ExitDo}
    ${EndIf}
    IntOp $1 $1 + 1
    ${If} $1 > 60
      nsExec::Exec `powershell -NoProfile -Command "Get-Process node | Where-Object Path -like '*\Tantalar\server\runtime\node.exe' | Stop-Process -Force"`
      Pop $0
      Sleep 2000
      ${ExitDo}
    ${EndIf}
    Sleep 1000
  ${Loop}
!macroend

; Files of the old version must not stay next to the new ones.
!macro NSIS_HOOK_PREINSTALL
  !insertmacro STOP_TANTALAR
  RMDir /r "$INSTDIR\server"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro STOP_TANTALAR
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  RMDir /r "$INSTDIR\server"
!macroend
