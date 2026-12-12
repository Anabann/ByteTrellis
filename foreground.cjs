'use strict';

const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const readline = require('node:readline');
const { promisify } = require('node:util');

const run = promisify(execFile);
const windowsCommand = String.raw`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -ErrorAction Stop @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ByteTrellisForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
}
'@
while ($null -ne [Console]::ReadLine()) {
  try {
    $window = [ByteTrellisForeground]::GetForegroundWindow()
    $windowClass = [System.Text.StringBuilder]::new(128)
    [void][ByteTrellisForeground]::GetClassName($window, $windowClass, $windowClass.Capacity)
    $owner = 0
    [void][ByteTrellisForeground]::GetWindowThreadProcessId($window, [ref]$owner)
    if ($owner -and $windowClass.ToString() -notin @('Progman','WorkerW','Shell_TrayWnd','Shell_SecondaryTrayWnd','ApplicationFrameWindow')) {
      $process = Get-Process -Id $owner -ErrorAction Stop
      if ($process.Path) {
        $name = $process.Description
        if (!$name) { $name = $process.ProcessName }
        [Console]::WriteLine((@{ name = $name; path = $process.Path } | ConvertTo-Json -Compress))
        continue
      }
    }
  } catch {}
  [Console]::WriteLine('null')
}
`;

const macCommand = `
ObjC.import('AppKit');
const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
JSON.stringify({
  name: ObjC.unwrap(app.localizedName),
  path: ObjC.unwrap(app.bundleURL.path),
  bundleId: ObjC.unwrap(app.bundleIdentifier)
});
`;

function foregroundReader(system) {
  if (system === 'darwin') return {
    read: async () => {
      const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macCommand], { timeout: 3500 });
      return JSON.parse(stdout);
    },
    close() {}
  };
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let child;
  let waiting;

  function close() {
    const process = child;
    child = null;
    process?.kill();
    waiting?.reject(new Error('Foreground reader stopped'));
    waiting = null;
  }

  function start() {
    const process = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(windowsCommand, 'utf16le').toString('base64')], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    });
    child = process;
    const lines = readline.createInterface({ input: process.stdout });
    lines.on('line', line => {
      if (process !== child || !waiting) return;
      try { waiting.resolve(JSON.parse(line)); }
      catch (error) { waiting.reject(error); }
      waiting = null;
    });
    const failed = () => { if (child === process) close(); };
    process.on('error', failed);
    process.stdin.on('error', failed);
    process.on('exit', failed);
  }

  return {
    read() {
      if (!child) start();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(close, 4500);
        waiting = {
          resolve: sample => { clearTimeout(timer); resolve(sample); },
          reject: error => { clearTimeout(timer); reject(error); }
        };
        child.stdin.write('\n');
      });
    },
    close
  };
}

module.exports = { foregroundReader };
