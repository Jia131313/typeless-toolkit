@echo off
setlocal
chcp 65001 >nul
title Typeless Toolkit - build
rem 脚本位于 build/ 子目录: 切回仓库根, 后续相对路径仍以根目录为基准
cd /d "%~dp0.."

set "CSC=C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"
for /f "delims=" %%V in ('powershell -NoProfile -Command "(ConvertFrom-Json -InputObject (Get-Content -Raw -Encoding UTF8 windows-build.json)).webview2_version"') do set "WV2_VERSION=%%V"
set "WV2_DIR=.build\webview2\%WV2_VERSION%"
set "WV2_CORE=%WV2_DIR%\lib\net462\Microsoft.Web.WebView2.Core.dll"
set "WV2_WINFORMS=%WV2_DIR%\lib\net462\Microsoft.Web.WebView2.WinForms.dll"
set "WV2_LOADER=%WV2_DIR%\runtimes\win-x64\native\WebView2Loader.dll"
set "WINDOWS_OUT=.build\windows"

if not exist ".build" mkdir ".build"
if not exist "%WINDOWS_OUT%" mkdir "%WINDOWS_OUT%"

if not exist "%CSC%" (
  echo [ERROR] .NET Framework C# compiler not found.
  exit /b 1
)

echo [1/4] Generating application icons...
"%CSC%" /nologo /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /platform:anycpu /out:.build\gen-icon.exe windows\gen-icon.cs
if errorlevel 1 exit /b 1
.build\gen-icon.exe
if errorlevel 1 exit /b 1

if not exist "%WV2_CORE%" (
  echo [2/4] Downloading Microsoft WebView2 SDK %WV2_VERSION%...
  rem 不用 Expand-Archive -Force:它在 .NET Framework 上会调用不存在的三参数 ExtractToDirectory 重载。
  rem 先清掉目标目录,再用 ZipFile.ExtractToDirectory 的稳定重载解压。
  if exist "%WV2_DIR%" rmdir /S /Q "%WV2_DIR%"
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $root='%WV2_DIR%'; $zip='.build\webview2.zip'; New-Item -ItemType Directory -Force -Path '.build' | Out-Null; Invoke-WebRequest -UseBasicParsing 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/%WV2_VERSION%/microsoft.web.webview2.%WV2_VERSION%.nupkg' -OutFile $zip; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory((Get-Item -LiteralPath $zip).FullName, $root); Remove-Item -LiteralPath $zip"
  if errorlevel 1 exit /b 1
)

echo [3/4] Compiling the single desktop application...
"%CSC%" /nologo /target:winexe /platform:x64 /win32icon:icon\tray-icon.ico /win32manifest:windows\app.manifest /out:"%WINDOWS_OUT%\TypelessToolkit.exe" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /reference:"%WV2_CORE%" /reference:"%WV2_WINFORMS%" windows\main.cs windows\ToolkitLocale.cs
if errorlevel 1 exit /b 1

copy /Y "%WV2_CORE%" "%WINDOWS_OUT%\Microsoft.Web.WebView2.Core.dll" >nul
copy /Y "%WV2_WINFORMS%" "%WINDOWS_OUT%\Microsoft.Web.WebView2.WinForms.dll" >nul
copy /Y "%WV2_LOADER%" "%WINDOWS_OUT%\WebView2Loader.dll" >nul
copy /Y "windows-build.json" "%WINDOWS_OUT%\windows-build.json" >nul

echo [4/4] Done: %WINDOWS_OUT%\TypelessToolkit.exe
endlocal
