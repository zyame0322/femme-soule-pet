'use strict';

const { spawn } = require('node:child_process');
const nodeFs = require('node:fs');
const { win32 } = require('node:path');
const { isWindowsPathSegment } = require('../runtime-paths');

const ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'];
// Encode only whitelisted constants. A request contributes a local numeric
// ID, never any text from the caller.
const OPS = new Map(['ping', 'quns', 'smtc'].map(op => [op, ',"op":' + JSON.stringify(op) + '}\n']));
const READY = 'ready';
const MAX_LINE = 64 * 1024;

// Windows PowerShell 5.1 reads -Command - in blocks. The blank line submits the
// entire script, then the stderr handshake keeps its parser from reading ahead
// into the JSON stream. Only ASCII source is sent before switching to UTF-8.
const HELPER = String.raw`& {
  $ErrorActionPreference = 'Stop'
  [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $shellReady = $false
  try {
    Add-Type -Namespace Pet -Name Shell -MemberDefinition '[System.Runtime.InteropServices.DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int state);'
    $shellReady = $true
  } catch {}
  function New-MediaClient {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
    $propertiesType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties,Windows.Media.Control,ContentType=WindowsRuntime]
    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetGenericArguments().Length -eq 1 -and
      $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1'
    } | Select-Object -First 1
    return @{
      readMedia = $asTask.MakeGenericMethod($propertiesType)
      request = $asTask.MakeGenericMethod($managerType).Invoke($null, @($managerType::RequestAsync()))
    }
  }
  function Test-MediaDenied($errorObject) {
    $cause = $errorObject.GetBaseException()
    return $cause -is [UnauthorizedAccessException] -or $cause.HResult -eq -2147024891
  }
  $audioRetry = [Diagnostics.Stopwatch]::new()
  function Get-AudioFallback {
    if (-not ('Pet.AudioFallback' -as [type])) {
      if ($audioRetry.IsRunning -and $audioRetry.ElapsedMilliseconds -lt 60000) { return $null }
      $src = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
namespace Pet {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  class MMDevEnum {}
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevEnum {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDev ppEndpoint);
  }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDev {
    [PreserveSig] int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
  }
  [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IASessionMgr2 {
    [PreserveSig] int GetAudioSessionControl(IntPtr AudioSessionGuid, int StreamFlags, out IntPtr SessionControl);
    [PreserveSig] int GetSimpleAudioVolume(IntPtr AudioSessionGuid, int StreamFlags, out IntPtr AudioVolume);
    [PreserveSig] int GetSessionEnumerator(out IASessionEnum SessionEnum);
  }
  [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IASessionEnum {
    [PreserveSig] int GetCount(out int SessionCount);
    [PreserveSig] int GetSession(int SessionCount, out IASessionCtrl Session);
  }
  [Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IASessionCtrl {
    [PreserveSig] int GetState(out int pRetVal);
  }
  [Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IASessionCtrl2 {
    [PreserveSig] int GetState(out int pRetVal);
    [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
    [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
    [PreserveSig] int GetGroupingParam(out Guid pRetVal);
    [PreserveSig] int SetGroupingParam(ref Guid Override, ref Guid EventContext);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr NewNotifications);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr NewNotifications);
    [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int GetProcessId(out uint pRetVal);
  }
  [Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAMeterInfo {
    [PreserveSig] int GetPeakValue(out float pfPeak);
  }
  public sealed class AudioHit {
    public string AppId;
    public string Title;
    public float Peak;
  }
  public static class AudioFallback {
    private static readonly HashSet<string> Players = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "cloudmusic", "qqmusic", "kugou", "kwmusic", "soda", "qishui",
      "foobar2000", "musicbee", "yesplaymusic", "lx-music-desktop", "applemusic", "spotify"
    };
    private static readonly HashSet<string> PreferredClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "OrpheusBrowserHost", "TXGuiFoundation", "kugou_ui"
    };
    private static readonly HashSet<string> Placeholders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "\u7f51\u6613\u4e91\u97f3\u4e50", "NetEase Cloud Music", "QQ\u97f3\u4e50", "QQ Music",
      "\u9177\u72d7\u97f3\u4e50", "\u9177\u6211\u97f3\u4e50", "\u6c7d\u6c34\u97f3\u4e50", "MusicBee",
      "foobar2000", "[foobar2000]", "YesPlayMusic", "\u6d1b\u96ea\u97f3\u4e50\u52a9\u624b",
      "Spotify", "Spotify Free", "Spotify Premium", "Apple Music"
    };
    private delegate bool EnumWinProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWinProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder name, int maxCount);
    // An audio subprocess can share its name with other instances. Prefer its
    // own windows, then fall back to the player's main UI (e.g. in the tray).
    private static string Prefix(string text, int limit) {
      int end = Math.Min(text.Length, limit);
      if (end > 0 && char.IsHighSurrogate(text[end - 1])) end--;
      return text.Substring(0, end);
    }
    private static readonly char[] Dashes = { '-', '\u2013', '\u2014' };
    private static string CompactTitle(string text, bool artistFirst) {
      const int budget = 1024;
      if (text.Length <= budget) return text;
      // Find the player before cutting either field. A middle separator can
      // be outside both 512-unit ends even when the title barely exceeds 1K.
      string suffix = "";
      int dash = text.LastIndexOfAny(Dashes);
      if (dash > 0 && text.Length - dash <= 64 && Placeholders.Contains(text.Substring(dash + 1).Trim())) {
        suffix = " - " + text.Substring(dash + 1).Trim();
        text = text.Substring(0, dash).TrimEnd();
      } else if (text.EndsWith("[foobar2000]", StringComparison.OrdinalIgnoreCase)) {
        suffix = " [foobar2000]";
        text = text.Substring(0, text.Length - "[foobar2000]".Length).TrimEnd();
      }
      int split = -1;
      for (int i = 1; i < text.Length - 1; i++) {
        if (Array.IndexOf(Dashes, text[i]) < 0 || !char.IsWhiteSpace(text[i - 1]) || !char.IsWhiteSpace(text[i + 1])) continue;
        split = i;
        if (artistFirst) break;
      }
      if (split < 0) return Prefix(text, budget - suffix.Length) + suffix;
      int fieldLimit = (budget - suffix.Length - 3) / 2;
      return Prefix(text.Substring(0, split).TrimEnd(), fieldLimit) + " - "
        + Prefix(text.Substring(split + 1).TrimStart(), fieldLimit) + suffix;
    }
    private sealed class TitleChoice {
      private string selected = "";
      private readonly bool artistFirst;
      public TitleChoice(bool artistFirst = false) { this.artistFirst = artistFirst; }
      public string Text { get { return CompactTitle(selected, artistFirst); } }
      private int rank = -1;
      public void Consider(string title, bool sameProcess, int priority) {
        if (string.IsNullOrWhiteSpace(title)) return;
        title = title.Trim();
        if (Placeholders.Contains(title)) return;
        int score = (sameProcess ? 3 : 0) + priority;
        if (score > rank || (score == rank && title.Length > selected.Length)) {
          selected = title;
          rank = score;
        }
      }
    }
    private static string ReadTitle(IntPtr hWnd) {
      if (hWnd == IntPtr.Zero) return "";
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return "";
      var sb = new StringBuilder(Math.Min(len, 65535) + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      return Prefix(sb.ToString().Trim(), 65535);
    }
    private static string ReadPlayerTitle(string procName, uint audioPid) {
      var pids = new HashSet<uint>();
      var best = new TitleChoice(String.Equals(procName, "kugou", StringComparison.OrdinalIgnoreCase));
      foreach (var p in Process.GetProcessesByName(procName)) {
        try {
          pids.Add((uint)p.Id);
          best.Consider(ReadTitle(p.MainWindowHandle), (uint)p.Id == audioPid, 2);
        } catch {}
        finally { try { p.Dispose(); } catch {} }
      }
      if (pids.Count == 0) return "";
      EnumWindows((hWnd, lParam) => {
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (!pids.Contains(pid)) return true;
        string text = ReadTitle(hWnd);
        if (string.IsNullOrEmpty(text)) return true;
        var cls = new StringBuilder(64);
        GetClassName(hWnd, cls, cls.Capacity);
        string className = cls.ToString();
        if (className.IndexOf("Lyric", StringComparison.OrdinalIgnoreCase) >= 0) return true;
        if (PreferredClasses.Contains(className)) best.Consider(text, pid == audioPid, 1);
        else if (text.IndexOf(" - ", StringComparison.Ordinal) > 0) best.Consider(text, pid == audioPid, 0);
        return true;
      }, IntPtr.Zero);
      return best.Text;
    }
    private static void Release(object value) {
      try { if (value != null) Marshal.ReleaseComObject(value); } catch {}
    }
    public static AudioHit Probe() {
      IMMDevEnum enumerator = null;
      IMMDev device = null;
      object mgrObj = null;
      IASessionEnum se = null;
      try {
        enumerator = (IMMDevEnum)new MMDevEnum();
        if (enumerator.GetDefaultAudioEndpoint(0, 1, out device) != 0 || device == null) return null;
        Guid iid = typeof(IASessionMgr2).GUID;
        if (device.Activate(ref iid, 23, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) return null;
        var mgr = (IASessionMgr2)mgrObj;
        if (mgr.GetSessionEnumerator(out se) != 0 || se == null) return null;
        return ScanSessions(se);
      } catch {
        return null;
      } finally {
        Release(se);
        Release(mgrObj);
        Release(device);
        Release(enumerator);
      }
    }
    private static AudioHit ScanSessions(IASessionEnum se) {
      int count;
      if (se.GetCount(out count) != 0 || count <= 0) return null;
      string bestApp = null;
      uint bestPid = 0;
      float bestPeak = -1f;
      for (int i = 0; i < count; i++) {
        IASessionCtrl ctrl = null;
        try {
          if (se.GetSession(i, out ctrl) != 0 || ctrl == null) continue;
          int state;
          if (ctrl.GetState(out state) != 0 || state != 1) continue;
          var ctrl2 = ctrl as IASessionCtrl2;
          uint pid = 0;
          if (ctrl2 == null || ctrl2.GetProcessId(out pid) != 0 || pid == 0) continue;
          string name;
          using (var proc = Process.GetProcessById((int)pid)) { name = proc.ProcessName; }
          if (string.IsNullOrEmpty(name) || !Players.Contains(name)) continue;
          float peak = 0f;
          var meter = ctrl as IAMeterInfo;
          if (meter != null && meter.GetPeakValue(out peak) != 0) continue;
          if (bestApp == null || peak > bestPeak) {
            bestApp = name.ToLowerInvariant();
            bestPid = pid;
            bestPeak = peak;
          }
        } catch {
          // A device switch or a player exiting must not discard other sessions.
          continue;
        } finally {
          Release(ctrl);
        }
      }
      if (bestApp == null) return null;
      return new AudioHit { AppId = bestApp, Peak = bestPeak, Title = ReadPlayerTitle(bestApp, bestPid) };
    }
  }
}
'@
      try { Add-Type -TypeDefinition $src } catch { $audioRetry.Restart(); return $null }
    }
    try { return [Pet.AudioFallback]::Probe() } catch { return $null }
  }
  function Limit-MediaText([string]$text, [int]$length = 200) {
    if ($text.Length -ge $length) {
      if ([char]::IsHighSurrogate($text[$length - 1])) { $length-- }
      $text = $text.Substring(0, $length)
    }
    return $text -replace '[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]', ''
  }
  # Only the fixed numeric version format may be emitted without a JSON encoder.
  $version = $PSVersionTable.PSVersion.ToString()
  $simpleVersion = $version -cmatch '\A[0-9]+(?:\.[0-9]+){1,3}\z'
  $manager = $null
  $smtcRetry = [Diagnostics.Stopwatch]::new()
  [Console]::Error.WriteLine('ready')
  while ($null -ne ($line = [Console]::ReadLine())) {
    $reply = @{ id = 0; ok = $false; reason = 'invalid_request' }
    $request = $null
    try {
      # Validate the complete compact JSON form emitted by request(),
      # including a positive exact decimal id and the case-sensitive op.
      # Anything else keeps the general JSON path, including larger ids.
      $fixed = $line.Length -le 34 -and $line -cmatch '\A\{"id":([1-9][0-9]{0,14}),"op":"(ping|quns|smtc)"\}\z'
      if ($fixed) {
        $request = @{ id = [long]$Matches[1]; op = $Matches[2] }
      } else {
        $request = ConvertFrom-Json -InputObject $line
      }
      $reply = @{ id = $request.id; ok = $true }
      switch -CaseSensitive ($request.op) {
        'ping' { $reply.version = $version }
        'quns' {
          $code = 0
          if (!$shellReady -or [Pet.Shell]::SHQueryUserNotificationState([ref]$code) -ne 0) {
            $reply.ok = $false
            $reply.reason = 'quns_unavailable'
          } else { $reply.stateCode = $code }
        }
        'smtc' {
          if ($null -eq $manager -and (!$smtcRetry.IsRunning -or $smtcRetry.ElapsedMilliseconds -ge 10000)) {
            $smtcError = 'smtc_unavailable'
            try {
              $client = New-MediaClient
              if ($client.request.Wait(2500)) { $manager = $client.request.Result }
              else { $smtcError = 'smtc_timeout' }
            } catch {
              if (Test-MediaDenied $_.Exception) {
                $smtcError = 'smtc_access_denied'
              }
            }
            if ($null -eq $manager) { $smtcRetry.Restart() }
          }
          if ($null -eq $manager) {
            $reply.ok = $false
            $reply.reason = $smtcError
            break
          }
          $session = $manager.GetCurrentSession()
          $reply.available = $null -ne $session
          $reply.status = 'stopped'
          $reply.title = $reply.artist = $reply.album = $reply.appId = ''
          if ($reply.available) {
            $reply.appId = Limit-MediaText $session.SourceAppUserModelId
            $playback = $session.GetPlaybackInfo()
            switch ([string]$playback.PlaybackStatus) {
              'Playing' { $reply.status = 'playing' }
              'Paused' { $reply.status = 'paused' }
            }
            $task = $client.readMedia.Invoke($null, @($session.TryGetMediaPropertiesAsync()))
            if (!$task.Wait(2500)) {
              $reply = @{ id = $request.id; ok = $false; reason = 'smtc_timeout' }
              break
            }
            $media = $task.Result
            # PlaybackType is nullable and may be absent on older clients.
            try { $reply.playbackType = [string]$playback.PlaybackType } catch { if (Test-MediaDenied $_.Exception) { throw } }
            if (!$reply.playbackType -or $reply.playbackType -eq 'Unknown') {
              try { $reply.playbackType = [string]$media.PlaybackType } catch { if (Test-MediaDenied $_.Exception) { throw } }
            }
            $reply.title = Limit-MediaText $media.Title
            $reply.artist = Limit-MediaText $media.Artist
            $reply.album = Limit-MediaText $media.AlbumTitle
          }
        }
        default { $reply.ok = $false; $reply.reason = 'invalid_op' }
      }
    } catch {
      $reply = @{ id = $reply.id; ok = $false; reason = 'query_failed' }
      if ($request.op -ceq 'smtc' -and (Test-MediaDenied $_.Exception)) { $reply.reason = 'smtc_access_denied' }
    }
    # Consider the same allowlisted players on recoverable SMTC faults.
    # A denied client must never cause an alternate media probe.
    if ($request.op -ceq 'smtc' -and $reply.reason -ne 'smtc_access_denied' -and
        ($reply.status -ne 'playing' -or $reply.playbackType -match '^(Video|Image|2|3)$')) {
      try {
        $fb = Get-AudioFallback
        if ($null -ne $fb) {
          $title = (Limit-MediaText $fb.Title 1024).Trim()
          if ($fb.Peak -gt 0 -or $title) {
            $reply = @{
              id = $request.id; ok = $true; available = $true; status = 'playing'; playbackType = 'Music'
              source = 'wasapi'; peak = $fb.Peak; appId = Limit-MediaText $fb.AppId
              title = $title; artist = ''; album = ''
            }
          }
        }
      } catch {}
    }
    # Only the exact numeric response schema can omit general serialization.
    # JSON with diagnostics, metadata or any other text stays on the generic path.
    [Console]::WriteLine($(if ($fixed -and $reply.ok -and $reply.Count -eq 3 -and
                              $request.op -ceq 'quns' -and $reply.stateCode -is [int] -and
                              $reply.stateCode -ge 1 -and $reply.stateCode -le 7) {
      '{"id":' + $request.id + ',"ok":true,"stateCode":' + $reply.stateCode + '}'
    } elseif ($fixed -and $reply.ok -and $reply.Count -eq 3 -and
              $request.op -ceq 'ping' -and $simpleVersion -and $reply.version -ceq $version) {
      '{"id":' + $request.id + ',"ok":true,"version":"' + $version + '"}'
    } else {
      ConvertTo-Json -InputObject $reply -Compress
    }))
  }
  exit 0
}

`;

function resolveTrustedPowerShell({ env = process.env, fs = nodeFs } = {}) {
  const invalid = { ok: false, reason: 'invalid_system_root' };
  try {
    const root = env.SystemRoot ?? env.SYSTEMROOT;
    if (typeof root !== 'string' || !/^[a-z]:\\/i.test(root)
        || !root.slice(3).split('\\').every(isWindowsPathSegment)) return invalid;

    // Resolve the kernel's SystemRoot independently of the environment. A
    // lookalike directory could contain copies of both Windows binaries.
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    const systemRoot = realpath('\\\\?\\GLOBALROOT\\SystemRoot');
    if (systemRoot.toLowerCase() !== root.toLowerCase()) return invalid;

    function matches(file, directory) {
      const stat = fs.lstatSync(file);
      return !stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile())
        && realpath(file).toLowerCase() === file.toLowerCase();
    }
    let dir = systemRoot.slice(0, 3);
    if (!matches(dir, true)) return invalid;
    for (const part of [...systemRoot.slice(3).split('\\'), 'System32']) {
      dir = win32.join(dir, part);
      if (!matches(dir, true)) return invalid;
    }
    for (const file of ['kernel32.dll', 'ntoskrnl.exe']) {
      if (!matches(win32.join(dir, file), false)) return invalid;
    }
    for (const part of ['WindowsPowerShell', 'v1.0']) {
      dir = win32.join(dir, part);
      if (!matches(dir, true)) return invalid;
    }
    const executable = win32.join(dir, 'powershell.exe');
    return matches(executable, false) ? { ok: true, executable } : invalid;
  } catch {
    return invalid;
  }
}

function createWin32Bridge({
  platform = process.platform, spawnFn = spawn, env = process.env, fs = nodeFs,
  // Allow for a cold PowerShell start and two bounded 2.5 s WinRT waits.
  requestTimeoutMs = 9000, backoffMs = [1000, 2000, 5000, 15000],
} = {}) {
  // A normal poll has no competitors. Keep the first request in a slot
  // and use the ordered map only for overlapping SMTC/QUNS/ping requests.
  let first = null;
  const pending = new Map();
  const retiring = new Set();
  let active = null;
  let nextId = 0;
  let failures = 0;
  let retryAt = 0;

  function complete(entry, result) {
    if (entry === first) first = null;
    else pending.delete(entry.id);
    clearTimeout(entry.timer);
    entry.resolve(result);
  }

  function terminate(instance) {
    clearTimeout(instance.killTimer);
    try {
      if (!instance.child.killed) instance.child.kill();
    } catch {
      // Keep trying the other children even if this process already exited.
    }
  }

  function retire(instance, reason, graceful = true) {
    if (instance !== active) return;
    active = null;
    if (reason !== 'stopped') {
      retryAt = Date.now() + (backoffMs[Math.min(failures++, backoffMs.length - 1)] ?? 0);
    }
    if (first) complete(first, { ok: false, reason });
    for (const entry of pending.values()) complete(entry, { ok: false, reason });
    if (!instance) return;
    retiring.add(instance);
    if (!graceful) return;
    instance.killTimer = setTimeout(() => terminate(instance), 500);
    instance.killTimer.unref();
    try { instance.child.stdin.end(); }
    catch { terminate(instance); }
  }

  function write(instance, line) {
    try { instance.child.stdin.write(line); }
    catch { retire(instance, 'write_failed'); }
  }

  function launch(executable) {
    const child = spawnFn(executable, ARGS, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const instance = active = { child, ready: false, stalled: false };
    child.once('exit', () => retire(instance, 'exited', false));
    child.once('close', () => {
      retire(instance, 'exited', false);
      clearTimeout(instance.killTimer);
      retiring.delete(instance);
    });
    child.on('error', () => retire(instance, 'spawn_failed'));
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on('error', () => retire(instance, 'pipe_error'));
    }
    let startupLength = 0, matched = 0;
    child.stderr.on('data', chunk => {
      if (active !== instance || instance.ready) return;
      const text = String(chunk);
      startupLength += text.length;
      if (startupLength > MAX_LINE) return retire(instance, 'startup_failed');
      // Match a trimmed "ready" line even across chunks, without retaining
      // previous log lines. A complete final line need not end with LF.
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\n') {
          if (matched === READY.length) break;
          matched = 0;
        } else if (matched >= 0) {
          if (ch === READY[matched]) matched++;
          else if ((matched !== 0 && matched !== READY.length) || !/\s/.test(ch)) matched = -1;
        }
      }
      if (matched !== READY.length) return;
      instance.ready = true;
      if (first) write(instance, first.line);
      for (const { line } of pending.values()) write(instance, line);
    });
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (active !== instance) return;
      // The buffered prefix is already known to contain no newline. Search
      // only fresh input; flatten a fragmented string once at JSON.parse.
      const text = typeof chunk === 'string' ? chunk : String(chunk);
      let start = 0, end;
      while (start < text.length && (end = text.indexOf('\n', start)) !== -1) {
        if (buffer.length + end - start > MAX_LINE) return retire(instance, 'response_too_large');
        // JSON permits trailing LF. Avoid slicing the usual complete line.
        const line = buffer + (!start && end === text.length - 1 ? text : text.slice(start, end));
        buffer = '';
        start = end + 1;
        let reply;
        try { reply = JSON.parse(line); } catch { continue; }
        if (typeof reply?.ok !== 'boolean') continue;
        const entry = first && first.id === reply.id ? first : pending.get(reply.id);
        if (!entry) continue;
        failures = 0;
        instance.stalled = false;
        complete(entry, reply);
      }
      if (buffer.length + text.length - start > MAX_LINE) return retire(instance, 'response_too_large');
      if (start < text.length) buffer += start ? text.slice(start) : text;
    });
    write(instance, HELPER);
  }

  function request(op) {
    if (platform !== 'win32') return Promise.resolve({ ok: false, reason: 'unsupported_platform' });
    const suffix = OPS.get(op);
    if (!suffix) return Promise.resolve({ ok: false, reason: 'invalid_op' });
    // Settings may replace a poller before its last sample returns. Retirement
    // drains pending synchronously, so these samples belong to the active child.
    if (op !== 'ping') {
      if (first?.op === op) return first.promise;
      if (pending.size) for (const entry of pending.values()) if (entry.op === op) return entry.promise;
    }
    if (active?.stalled) return Promise.resolve({ ok: false, reason: 'timeout' });
    if (!active) {
      if (Date.now() < retryAt) return Promise.resolve({ ok: false, reason: 'backoff' });
      const resolved = resolveTrustedPowerShell({ env, fs });
      if (!resolved.ok) return Promise.resolve(resolved);
      try { launch(resolved.executable); } catch { retire(active, 'spawn_failed'); }
      if (!active) return Promise.resolve({ ok: false, reason: 'spawn_failed' });
    }
    const instance = active;
    const id = ++nextId;
    const line = '{"id":' + id + suffix;
    const entry = { id, op, line, promise: null, resolve: null, timer: null };
    const promise = entry.promise = new Promise(resolve => { entry.resolve = resolve; });
    entry.timer = setTimeout(() => {
      complete(entry, { ok: false, reason: 'timeout' });
      if (!first && pending.size === 0) retire(instance, 'timeout');
      else instance.stalled = true;
    }, requestTimeoutMs);
    if (!first && !pending.size) first = entry;
    else pending.set(id, entry);
    if (instance.ready) write(instance, line);
    return promise;
  }

  function stop({ force = false } = {}) {
    failures = retryAt = 0;
    retire(active, 'stopped', !force);
    if (force) for (const instance of retiring) terminate(instance);
  }

  return { request, stop };
}

module.exports = { createWin32Bridge, resolveTrustedPowerShell };
