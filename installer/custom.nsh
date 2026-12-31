!macro customUnInstall
  ; 清理旧版本 runtime 目录，防止覆盖安装或升级后残留多余文件触发清单校验失败
  RMDir /r "$INSTDIR\resources\runtime"
  ${ifNot} ${isUpdated}
    ${ifNot} ${Silent}
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON1 "是否保留精工Agent本地会话、项目工作区和设置？选择‘否’将删除当前用户的应用数据。" IDYES keepUserData
      RMDir /r "$LOCALAPPDATA\JinggongAgent"
      keepUserData:
    ${endIf}
  ${endIf}
!macroend
