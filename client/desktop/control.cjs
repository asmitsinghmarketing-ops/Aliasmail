'use strict';

// Screen control (like AnyDesk, inside a call): a teammate who sees your shared screen moves your
// mouse and types, after you allow it. Only for a whole shared screen (not one window), only while
// you allow it, and an always-on-top bar shows who is in control with a Stop button.
//
// Windows input goes through a small helper (PowerShell running a few lines of C# that call
// SendInput), so the app needs no native modules. The helper only reads simple commands from us.
const { spawn } = require('node:child_process');
const { BrowserWindow, screen } = require('electron');

const HELPER_SOURCE = `
using System;
using System.Runtime.InteropServices;
public static class NxInput {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  static void Send(INPUT input) { SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT))); }
  static void Mouse(uint flags, int data) { INPUT i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = (uint)data; Send(i); }
  static void Key(ushort vk, ushort scan, uint flags) { INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; Send(i); }
  static bool Extended(int vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0xA3 || vk == 0xA5 || vk == 0x6F; }
  public static void Run() {
    SetProcessDPIAware();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      try {
        string[] p = line.Split(' ');
        switch (p[0]) {
          case "M": SetCursorPos(int.Parse(p[1]), int.Parse(p[2])); break;
          case "D": Mouse(p[1] == "R" ? 0x0008u : p[1] == "M" ? 0x0020u : 0x0002u, 0); break;
          case "U": Mouse(p[1] == "R" ? 0x0010u : p[1] == "M" ? 0x0040u : 0x0004u, 0); break;
          case "W": Mouse(0x0800, int.Parse(p[1])); break;
          case "H": Mouse(0x1000, int.Parse(p[1])); break;
          case "KD": { int vk = int.Parse(p[1]); Key((ushort)vk, 0, Extended(vk) ? 1u : 0u); break; }
          case "KU": { int vk = int.Parse(p[1]); Key((ushort)vk, 0, (Extended(vk) ? 1u : 0u) | 2u); break; }
          case "T": { int c = int.Parse(p[1]); string s = char.ConvertFromUtf32(c); foreach (char ch in s) { Key(0, ch, 4); Key(0, ch, 6); } break; }
        }
      } catch { }
    }
  }
}`;

const SCRIPT = `$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @'\n${HELPER_SOURCE}\n'@\n[NxInput]::Run()`;

// KeyboardEvent.code -> Windows virtual-key code.
const VK = {
  Backspace: 0x08, Tab: 0x09, Enter: 0x0D, NumpadEnter: 0x0D, Escape: 0x1B, Space: 0x20, CapsLock: 0x14,
  PageUp: 0x21, PageDown: 0x22, End: 0x23, Home: 0x24, ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
  PrintScreen: 0x2C, Insert: 0x2D, Delete: 0x2E, MetaLeft: 0x5B, MetaRight: 0x5C, ContextMenu: 0x5D,
  ShiftLeft: 0xA0, ShiftRight: 0xA1, ControlLeft: 0xA2, ControlRight: 0xA3, AltLeft: 0xA4, AltRight: 0xA5,
  Semicolon: 0xBA, Equal: 0xBB, Comma: 0xBC, Minus: 0xBD, Period: 0xBE, Slash: 0xBF, Backquote: 0xC0,
  BracketLeft: 0xDB, Backslash: 0xDC, BracketRight: 0xDD, Quote: 0xDE,
  NumpadMultiply: 0x6A, NumpadAdd: 0x6B, NumpadSubtract: 0x6D, NumpadDecimal: 0x6E, NumpadDivide: 0x6F,
};
for (let i = 0; i < 26; i++) VK[`Key${String.fromCharCode(65 + i)}`] = 0x41 + i;
for (let i = 0; i < 10; i++) { VK[`Digit${i}`] = 0x30 + i; VK[`Numpad${i}`] = 0x60 + i; }
for (let i = 1; i <= 12; i++) VK[`F${i}`] = 0x6F + i;

let lastShare = null; // the source picked in the share dialog
let active = null; // { name, display, helper, overlay, keys:Set, buttons:Set }
let onStopped = () => {};

/** The share dialog picked a source (screen or window). */
function rememberShare(source) {
  lastShare = source || null;
}

/** Can this computer be controlled right now? { ok, reason }. */
function availability() {
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported' };
  if (!lastShare) return { ok: false, reason: 'not-sharing' };
  if (!String(lastShare.id || '').startsWith('screen:')) return { ok: false, reason: 'window' };
  return { ok: true };
}

function displayFor(source) {
  const displays = screen.getAllDisplays();
  return displays.find((d) => String(d.id) === String(source?.display_id)) || screen.getPrimaryDisplay();
}

function startHelper() {
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
  const helper = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
  helper.on('exit', () => { if (active?.helper === helper) stop('helper'); });
  helper.stdin.on('error', () => {});
  return helper;
}

function showOverlay(name, display) {
  const width = 460;
  const height = 52;
  const overlay = new BrowserWindow({
    width, height,
    x: Math.round(display.workArea.x + (display.workArea.width - width) / 2),
    y: display.workArea.y + 12,
    frame: false, resizable: false, movable: true, minimizable: false, maximizable: false, fullscreenable: false,
    alwaysOnTop: true, skipTaskbar: true, focusable: false, transparent: false, backgroundColor: '#141416',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setVisibleOnAllWorkspaces(true);
  const safeName = String(name || 'A teammate').replace(/[<>&"]/g, '');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;background:#141416;color:#fff;font:600 14px 'Segoe UI',system-ui,sans-serif;-webkit-app-region:drag;user-select:none}
    .bar{display:flex;align-items:center;gap:10px;height:100%;padding:0 8px 0 16px;box-sizing:border-box;border:1px solid #3a3a40;border-radius:12px}
    .dot{width:10px;height:10px;border-radius:50%;background:#ff5d5d;box-shadow:0 0 0 4px rgba(255,93,93,.2)}
    .text{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    button{-webkit-app-region:no-drag;height:36px;padding:0 18px;border:0;border-radius:9px;background:#e5484d;color:#fff;font:700 14px 'Segoe UI',system-ui,sans-serif;cursor:pointer}
    button:hover{background:#c93c40}
  </style></head><body><div class="bar"><span class="dot"></span><span class="text">${safeName} is controlling your screen</span><button onclick="window.close()">Stop</button></div></body></html>`;
  void overlay.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  overlay.on('closed', () => { if (active?.overlay === overlay) stop('local'); });
  return overlay;
}

/** The person sharing allowed control: start taking input. */
function start(name) {
  const can = availability();
  if (!can.ok) return can;
  stop('restart');
  const display = displayFor(lastShare);
  active = { name, display, helper: startHelper(), overlay: null, keys: new Set(), buttons: new Set() };
  active.overlay = showOverlay(name, display);
  return { ok: true };
}

function write(line) {
  if (!active?.helper?.stdin?.writable) return;
  active.helper.stdin.write(`${line}\n`);
}

const clamp = (n) => Math.min(1, Math.max(0, Number(n) || 0));

/** One input event from the controlling teammate (already checked to be them by the page). */
function input(event) {
  if (!active || !event || typeof event !== 'object') return;
  const { display } = active;
  switch (event.t) {
    case 'move':
    case 'down':
    case 'up': {
      const b = display.bounds;
      const dip = { x: b.x + clamp(event.x) * (b.width - 1), y: b.y + clamp(event.y) * (b.height - 1) };
      const point = process.platform === 'win32' ? screen.dipToScreenPoint(dip) : dip;
      write(`M ${Math.round(point.x)} ${Math.round(point.y)}`);
      if (event.t === 'move') return;
      const button = event.b === 2 ? 'R' : event.b === 1 ? 'M' : 'L';
      if (event.t === 'down') active.buttons.add(button); else active.buttons.delete(button);
      write(`${event.t === 'down' ? 'D' : 'U'} ${button}`);
      return;
    }
    case 'wheel': {
      const dy = Math.max(-1200, Math.min(1200, Math.round(-Number(event.dy) || 0)));
      const dx = Math.max(-1200, Math.min(1200, Math.round(Number(event.dx) || 0)));
      if (dy) write(`W ${dy}`);
      if (dx) write(`H ${dx}`);
      return;
    }
    case 'key': {
      const vk = VK[String(event.code || '')];
      const key = String(event.key || '');
      const shortcut = event.ctrl || event.alt || event.meta;
      if (event.down) {
        // Plain typing goes in as the character itself, so any keyboard layout types what was meant.
        if ([...key].length === 1 && !shortcut) {
          write(`T ${key.codePointAt(0)}`);
          return;
        }
        if (!vk) return;
        active.keys.add(vk);
        write(`KD ${vk}`);
      } else if (vk && active.keys.has(vk)) {
        active.keys.delete(vk);
        write(`KU ${vk}`);
      }
      return;
    }
    default:
  }
}

/** Stop taking input: release anything still held down, close the bar and the helper. */
function stop(why = 'remote') {
  const was = active;
  if (!was) return;
  active = null;
  try {
    for (const vk of was.keys) was.helper.stdin.write(`KU ${vk}\n`);
    for (const b of was.buttons) was.helper.stdin.write(`U ${b}\n`);
    was.helper.stdin.end();
  } catch { /* already gone */ }
  setTimeout(() => { try { was.helper.kill(); } catch { /* gone */ } }, 500);
  if (was.overlay && !was.overlay.isDestroyed()) was.overlay.destroy();
  if (why !== 'remote' && why !== 'restart') onStopped(why);
}

function onStop(fn) {
  onStopped = fn;
}

module.exports = { rememberShare, availability, start, input, stop, onStop, isActive: () => Boolean(active) };
