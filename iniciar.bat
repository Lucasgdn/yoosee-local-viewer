@echo off
title Camera Garagem
cd /d "%~dp0"

if not exist "bin\ffmpeg\bin\ffmpeg.exe" (
  echo Baixando ffmpeg...
  powershell -NoProfile -Command "curl.exe -L -o bin\ffmpeg.zip https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip; Expand-Archive -Force bin\ffmpeg.zip bin\tmp; $d = Get-ChildItem bin\tmp -Directory | Select-Object -First 1; Move-Item $d.FullName bin\ffmpeg; Remove-Item -Recurse -Force bin\tmp, bin\ffmpeg.zip"
)

node server.js %*
pause
