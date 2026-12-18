; One-click, per-user NSIS otherwise uses the npm package name under Programs.
!define /redef APP_FILENAME "${PRODUCT_FILENAME}"
!define OA_PROTOCOL "Software\Classes\open-artifacts"
!define OA_DOCUMENT "${APP_ID}.document"

; electron-builder's fileAssociations also overwrites the user's default
; handler. Advertise Open With only, and remove only our own values.
!macro removeEmptyKey KEY
  ; In the bundled NSIS 3.0.4.1 /ifempty only checks for subkeys. A default
  ; value has an empty name, so check the error flag, not the returned name.
  ClearErrors
  EnumRegValue $0 HKCU "${KEY}" 0
  ${If} ${Errors}
    DeleteRegKey /ifempty HKCU "${KEY}"
  ${EndIf}
!macroend

!macro openWith EXT
  !ifdef BUILD_UNINSTALLER
    DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "${OA_DOCUMENT}"
    !insertmacro removeEmptyKey "Software\Classes\.${EXT}\OpenWithProgids"
    !insertmacro removeEmptyKey "Software\Classes\.${EXT}"
  !else
    WriteRegNone HKCU "Software\Classes\.${EXT}\OpenWithProgids" "${OA_DOCUMENT}"
  !endif
!macroend

!macro documentTypes
  !insertmacro openWith md
  !insertmacro openWith markdown
  !insertmacro openWith html
  !insertmacro openWith htm
  !insertmacro openWith pdf
  !insertmacro openWith csv
  !insertmacro openWith txt
  !insertmacro openWith png
  !insertmacro openWith jpg
  !insertmacro openWith jpeg
  !insertmacro openWith gif
  !insertmacro openWith webp
  !insertmacro openWith svg
!macroend

!macro customInstall
  WriteRegStr HKCU "${OA_PROTOCOL}" "" "URL:open-artifacts"
  WriteRegStr HKCU "${OA_PROTOCOL}" "URL Protocol" ""
  WriteRegStr HKCU "${OA_PROTOCOL}\DefaultIcon" "" '"$appExe",0'
  WriteRegStr HKCU "${OA_PROTOCOL}\shell\open\command" "" '"$appExe" "%1"'

  WriteRegStr HKCU "Software\Classes\${OA_DOCUMENT}" "" "Open Artifacts document"
  WriteRegStr HKCU "Software\Classes\${OA_DOCUMENT}\DefaultIcon" "" '"$appExe",0'
  WriteRegStr HKCU "Software\Classes\${OA_DOCUMENT}\shell\open\command" "" '"$appExe" "%1"'
  !insertmacro documentTypes
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro customUnInstall
  ; A portable copy may have taken over the protocol since installation.
  ReadRegStr $0 HKCU "${OA_PROTOCOL}\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
    DeleteRegKey HKCU "${OA_PROTOCOL}"
  ${Else}
    ReadRegStr $0 HKCU "${OA_PROTOCOL}\DefaultIcon" ""
    ${If} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
      DeleteRegKey HKCU "${OA_PROTOCOL}\DefaultIcon"
    ${EndIf}
  ${EndIf}
  !insertmacro documentTypes
  DeleteRegKey HKCU "Software\Classes\${OA_DOCUMENT}"

  ; electron-builder keeps a second copy of setup outside the app directory.
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  ${GetParent} "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}" $0
  RMDir "$0"
!macroend
