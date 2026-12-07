@echo off
rem Makes a verified backup of the OR VIP database and uploaded files now. Nothing is deleted or restored.
start "" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "%~dp0backup-or-vip.ps1" %*
