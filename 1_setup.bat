@echo off
chcp 65001 >nul
title DualStudio - First-Time Setup
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1"
pause
