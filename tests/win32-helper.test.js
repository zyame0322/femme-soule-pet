'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createWin32Bridge } = require('../src/main/services/win32-bridge');
const { parseFallbackTitle } = require('../src/main/services/media-service');

const windows = { skip: process.platform !== 'win32' };

// Exercise the real PowerShell loop, task waits, JSON framing and QUNS. Replace
// device inputs so neither desktop media permissions nor real playback matter.
const fakeClient = String.raw`  function New-MediaClient {
    $script:attempts++
    $init = [Threading.Tasks.TaskCompletionSource[object]]::new()
    $manager = [PSCustomObject]@{}
    $manager | Add-Member ScriptMethod GetCurrentSession {
      $session = [PSCustomObject]@{ SourceAppUserModelId = 'd' * 65536 }
      $session | Add-Member ScriptMethod GetPlaybackInfo {
        if ($scenario -eq 'cooldown') { return @{ PlaybackStatus = 'Paused' } }
        if ($scenario -eq 'fallback') {
          switch ($request.id) {
            3 { return @{ PlaybackStatus = 'Paused' } }
            4 { return @{ PlaybackStatus = 'Playing'; PlaybackType = 'Video' } }
            { $_ -ge 6 } { return @{ PlaybackStatus = 'Paused' } }
          }
        }
        return @{ PlaybackStatus = 'Playing' }
      }
      $session | Add-Member ScriptMethod TryGetMediaPropertiesAsync {
        $read = [Threading.Tasks.TaskCompletionSource[object]]::new()
        if ($scenario -eq 'fallback' -and $request.id -eq 1) {
          $read.SetException([InvalidOperationException]::new())
        } elseif ($scenario -eq 'fallback' -and $request.id -eq 2) {
          $read.SetException([UnauthorizedAccessException]::new())
        } elseif ($scenario -ne 'hang_read') {
          $read.SetResult(@{
            Title = 'a' * 65536
            Artist = [string][char]10 + [char]0 + [char]0x202e + ('b' * 65536)
            AlbumTitle = ('c' * 199) + [char]::ConvertFromUtf32(0x1f3b5) + ('c' * 65536)
          })
        }
        return $read.Task
      }
      return $session
    }
    $reader = [PSCustomObject]@{}
    $reader | Add-Member ScriptMethod Invoke { return $args[1][0] }
    if ($scenario -eq 'denied') {
      $init.SetException([UnauthorizedAccessException]::new())
    } elseif ($scenario -eq 'retry' -and $script:attempts -eq 1) {
      $init.SetException([InvalidOperationException]::new())
    } elseif ($scenario -ne 'hang_init') { $init.SetResult($manager) }
    return @{ request = $init.Task; readMedia = $reader }
  }`;

// Compile the real audio helper, exercise title selection and inspect its COM
// signatures, but keep the tests independent of installed players and devices.
const fakeAudio = String.raw`    private sealed class Sessions : IASessionEnum, IASessionCtrl {
      public int Reads;
      public int GetCount(out int count) { count = 3; return 0; }
      public int GetSession(int i, out IASessionCtrl session) {
        if (i == 0) throw new COMException();
        session = this;
        return 0;
      }
      public int GetState(out int state) { Reads++; state = 0; return 0; }
    }
    public static AudioHit Sample(int id) {
      var sessions = new Sessions();
      ScanSessions(sessions);
      if (sessions.Reads != 2) throw new Exception("Session or release fault aborted enumeration");
      foreach (var type in typeof(AudioFallback).Assembly.GetTypes()) {
        if (!type.IsInterface) continue;
        foreach (var method in type.GetMethods()) {
          if ((method.GetMethodImplementationFlags() & System.Reflection.MethodImplAttributes.PreserveSig) == 0)
            throw new Exception("Missing PreserveSig: " + method.Name);
        }
      }
      var title = new TitleChoice();
      title.Consider("MusicBee", true, 2);
      title.Consider("\u7f51\u6613\u4e91\u97f3\u4e50", true, 2);
      if (id == 1) {
        title.Consider("Other instance - Artist", false, 2);
        title.Consider(new string('s', 240) + " - Singer - MusicBee", true, 1);
      } else if (id >= 9) {
        var ascii = new string('A', 513);
        var emoji = new StringBuilder();
        for (int i = 0; i < 257; i++) emoji.Append(char.ConvertFromUtf32(0x1f3a4));
        title.Consider((id == 9 ? ascii + " - " + emoji : emoji + " - " + ascii) + " - MusicBee", true, 1);
      } else if (id >= 6) {
        var prefix = new StringBuilder();
        if (id == 7) prefix.Append('a', 1025);
        else {
          if (id == 8) prefix.Append('a');
          for (int i = 0; i < 510; i++) prefix.Append(char.ConvertFromUtf32(0x1f3b5));
        }
        title.Consider(prefix.ToString() + " - Singer - MusicBee", true, 1);
      }
      return new AudioHit { AppId = "musicbee", Title = title.Text, Peak = id == 3 ? 0 : 0.25f };
    }`;

function fixture(t, scenario) {
  let launches = 0;
  const bridge = createWin32Bridge({
    requestTimeoutMs: 10000,
    spawnFn(...args) {
      launches++;
      const child = spawn(...args);
      const write = child.stdin.write.bind(child.stdin);
      t.mock.method(child.stdin, 'write', source => {
        // Advance the retry clock by five seconds per request after the first.
        let script = source.replace(/^  function New-MediaClient \{.*?^  \}/ms,
          () => "  $scenario = '" + scenario + "'\n" + fakeClient)
          .replace('$smtcRetry.ElapsedMilliseconds', '(5000 * ($request.id - 1))')
          .replace('function Get-AudioFallback {', 'function Get-AudioFallback { $script:probes++')
          .replace('[Console]::WriteLine(', '$reply.attempts = [int]$script:attempts; $reply.probes = [int]$script:probes; $reply.compiles = [int]$script:compiles; [Console]::WriteLine(');
        if (scenario === 'fallback') {
          script = script.replace('public static class AudioFallback {', '$&\n' + fakeAudio)
            .replace('[Pet.AudioFallback]::Probe()', '[Pet.AudioFallback]::Sample($request.id)');
        } else if (scenario === 'cooldown') {
          script = script.replace('Add-Type -TypeDefinition $src', "$script:compiles++; throw 'blocked'")
            .replace('$audioRetry.ElapsedMilliseconds', '(20000 * ($request.id - 1))');
        } else {
          script = script.replace('$script:probes++', '$script:probes++; return $null');
        }
        return write(script);
      }, { times: 1 });
      return child;
    },
  });
  t.after(() => bridge.stop({ force: true }));
  t.after(() => assert.equal(launches, 1));
  return bridge;
}

test('fullscreen-only PowerShell requests never initialize the WinRT client', windows, async t => {
  const bridge = fixture(t, 'normal');
  for (let i = 0; i < 2; i++) {
    const result = await bridge.request('quns');
    assert.ok(result.ok, result.reason);
    assert.equal(result.attempts, 0);
  }
});

test('PowerShell caps 65,536-character media fields before serialization and serves queued QUNS', windows, async t => {
  const bridge = fixture(t, 'normal');
  const [media, fullscreen] = await Promise.all([bridge.request('smtc'), bridge.request('quns')]);
  assert.ok(media.ok, media.reason);
  assert.equal(media.status, 'playing');
  assert.equal(media.title, 'a'.repeat(200));
  assert.equal(media.artist, 'b'.repeat(197));
  assert.equal(media.album, 'c'.repeat(199)); // No dangling high surrogate.
  assert.equal(media.appId, 'd'.repeat(200));
  assert.ok(fullscreen.ok, fullscreen.reason);
  assert.equal(fullscreen.attempts, 1);
});

test('SMTC retries a faulted initialization after cooldown and reuses the recovered manager', windows, async t => {
  const bridge = fixture(t, 'retry');
  for (let i = 0; i < 2; i++) {
    const failed = await bridge.request('smtc');
    assert.equal(failed.reason, 'smtc_unavailable');
    assert.equal(failed.attempts, 1);
  }
  for (let i = 0; i < 2; i++) {
    const media = await bridge.request('smtc');
    assert.ok(media.ok, media.reason);
    assert.equal(media.attempts, 2);
  }
});

test('SMTC recognizes access denial inside a faulted .NET task', windows, async t => {
  const bridge = fixture(t, 'denied');
  const media = await bridge.request('smtc');
  assert.equal(media.ok, false);
  assert.equal(media.reason, 'smtc_access_denied');
  assert.equal(media.probes, 0);
  assert.ok((await bridge.request('quns')).ok);
});

for (const phase of ['init', 'read']) {
  test('a hung SMTC ' + phase + ' task times out without retiring QUNS', windows, async t => {
    const bridge = fixture(t, 'hang_' + phase);
    const [media, fullscreen] = await Promise.all([bridge.request('smtc'), bridge.request('quns')]);
    assert.equal(media.ok, false);
    assert.equal(media.reason, 'smtc_timeout');
    assert.ok(fullscreen.ok, fullscreen.reason);
    assert.equal(fullscreen.attempts, 1);
  });
}

test('audio fallback preserves HRESULTs, ignores silent brands and prefers the playing PID after SMTC errors', windows, async t => {
  const bridge = fixture(t, 'fallback');
  const recovered = await bridge.request('smtc');
  assert.equal(recovered.source, 'wasapi', recovered.reason);
  assert.equal(recovered.title, 's'.repeat(240) + ' - Singer - MusicBee');
  assert.equal(recovered.peak, 0.25);
  const denied = await bridge.request('smtc');
  assert.equal(denied.reason, 'smtc_access_denied');
  assert.equal(denied.probes, 1);
  const paused = await bridge.request('smtc');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.probes, 2);
  const video = await bridge.request('smtc');
  assert.equal(video.source, 'wasapi');
  assert.equal(video.title, '');
  assert.equal(video.peak, 0.25);
  const music = await bridge.request('smtc');
  assert.equal(music.probes, 3);
  assert.equal(music.status, 'playing');
  assert.equal(music.source, undefined);
  for (const prefix of ['🎵'.repeat(510), 'a'.repeat(1025), 'a' + '🎵'.repeat(510)]) {
    const long = await bridge.request('smtc');
    assert.equal(long.source, 'wasapi', long.reason);
    assert.ok(long.title.length <= 1024);
    assert.ok(long.title.endsWith(' - Singer - MusicBee'));
    assert.ok(!long.title.includes('\uFFFD'));
    assert.deepEqual(parseFallbackTitle(long.title, long.appId),
      { title: Array.from(prefix).slice(0, 160).join(''), artist: 'Singer' });
  }
  const ascii = 'A'.repeat(160), emoji = '🎤'.repeat(160);
  for (const [title, artist] of [[ascii, emoji], [emoji, ascii]]) {
    const both = await bridge.request('smtc');
    assert.equal(both.source, 'wasapi', both.reason);
    assert.ok(both.title.length <= 1024 && both.title.endsWith(' - MusicBee'));
    assert.ok(both.title.isWellFormed() && !both.title.includes('\uFFFD'));
    assert.deepEqual(parseFallbackTitle(both.title, both.appId), { title, artist });
  }
});

test('failed WASAPI compilation cools down for 60 seconds and leaves QUNS available', windows, async t => {
  const bridge = fixture(t, 'cooldown');
  for (const expected of [1, 1, 1, 2]) {
    const result = await bridge.request('smtc');
    assert.equal(result.status, 'paused');
    assert.equal(result.compiles, expected);
  }
  assert.ok((await bridge.request('quns')).ok);
});
