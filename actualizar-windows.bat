@echo off
chcp 65001 >nul
title Sistemas VB Seguridad Integral - Actualizar

rem Se copia a TEMP y se ejecuta desde ahi, porque este mismo archivo se reemplaza al actualizar.
if not "%~1"=="" goto :update
copy /y "%~f0" "%TEMP%\svb-actualizar.bat" >nul
"%TEMP%\svb-actualizar.bat" "%~dp0."

:update
set "DEST=%~f1"
set "TMPD=%TEMP%\svb-update"
echo.
echo  Actualizando Sistemas VB Seguridad Integral en:
echo  %DEST%
echo  Tu configuracion .env, los registros y las fotos NO se tocan.
echo.
if exist "%TMPD%" rmdir /s /q "%TMPD%"
mkdir "%TMPD%"
echo Descargando la ultima version...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/raveholding/SistemasVBSeguridadIntegral/archive/refs/heads/main.zip' -OutFile '%TMPD%\svb.zip'; Expand-Archive -Force -Path '%TMPD%\svb.zip' -DestinationPath '%TMPD%'"
if errorlevel 1 goto :fail
rem La carpeta del ZIP se llama como el repositorio: se detecta sola por si cambia de nombre.
set "SRC="
for /d %%D in ("%TMPD%\*-main") do set "SRC=%%~fD"
if not defined SRC goto :fail
if not exist "%SRC%\index.html" goto :fail

echo Instalando...
robocopy "%SRC%" "%DEST%" /E /XF .env /XD data bin node_modules .git /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 goto :fail
rmdir /s /q "%TMPD%"

echo.
echo  =============================================
echo   LISTO: Sistemas VB Seguridad Integral actualizado.
echo   1. Cerra la ventana negra del sistema si esta abierta.
echo   2. Abri de nuevo iniciar-windows.
echo   3. En el navegador apreta Ctrl + F5.
echo  =============================================
echo.
pause
exit

:fail
echo.
echo [!] No se pudo actualizar. Revisa la conexion a internet y volve a intentar.
pause
exit
