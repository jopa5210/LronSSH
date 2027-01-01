; IronSSH 安装/卸载界面统一品牌定制（翡翠绿 #10A37F）
; 1) 统一安装/卸载各页背景色与文字色（浅翡翠白底 + 深青灰字），与翡翠绿横幅/竖幅呼应
!define MUI_BGCOLOR "F4FBF8"
!define MUI_TEXTCOLOR "1E2A27"

; 2) 覆盖底部 "Nullsoft Install System vX.XX" 水印
;    模板中的 BrandingText "${COPYRIGHT}" 在 COPYRIGHT 为空时会回退到 NSIS 默认字样，
;    因此改用 MUI 的 GUI 初始化回调在运行时替换 branding 控件文本
!define MUI_CUSTOMFUNCTION_GUIINIT IronSSH_GuiInit
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.IronSSH_UnGuiInit

Function IronSSH_GuiInit
  GetDlgItem $0 $HWNDPARENT 1256
  SendMessage $0 ${WM_SETTEXT} 0 "STR:IronSSH  ·  SSH / SFTP 远程终端"
FunctionEnd

Function un.IronSSH_UnGuiInit
  GetDlgItem $0 $HWNDPARENT 1256
  SendMessage $0 ${WM_SETTEXT} 0 "STR:IronSSH  ·  SSH / SFTP 远程终端"
FunctionEnd
