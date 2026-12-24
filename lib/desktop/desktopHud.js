const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const HUD_VERSION = 'desktop-hud-v1';

const HUD_CSHARP_SOURCE = String.raw`
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class DesktopHudProgram {
  private const uint WS_POPUP = 0x80000000;
  private const uint WS_EX_TOPMOST = 0x00000008;
  private const uint WS_EX_TRANSPARENT = 0x00000020;
  private const uint WS_EX_TOOLWINDOW = 0x00000080;
  private const uint WS_EX_LAYERED = 0x00080000;
  private const uint WS_EX_NOACTIVATE = 0x08000000;
  private const int SW_SHOWNOACTIVATE = 4;
  private const int SW_HIDE = 0;
  private const uint SWP_NOACTIVATE = 0x0010;
  private const uint SWP_NOMOVE = 0x0002;
  private const uint SWP_NOSIZE = 0x0001;
  private const uint SWP_NOZORDER = 0x0004;
  private const uint SWP_SHOWWINDOW = 0x0040;
  private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  private static readonly IntPtr HWND_MESSAGE = new IntPtr(-3);

  private const uint ULW_ALPHA = 0x00000002;
  private const byte AC_SRC_OVER = 0x00;
  private const byte AC_SRC_ALPHA = 0x01;
  private const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
  private const uint SPI_GETWORKAREA = 0x0030;
  private const uint WM_TIMER = 0x0113;
  private const uint WM_APP_WAKE = 0x8001;
  private const uint WM_APP_QUIT = 0x8002;
  private const uint WM_DESTROY = 0x0002;
  private const int UOI_NAME = 2;
  private const uint DESKTOP_READOBJECTS = 0x0001;
  private const int LOGPIXELSX = 88;
  private const int MAX_EFFECTS = 6;

  private static readonly UIntPtr TIMER_ANIM = new UIntPtr(1);
  private static readonly UIntPtr TIMER_IDLE = new UIntPtr(2);

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct POINT {
    public int X;
    public int Y;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct SIZE {
    public int cx;
    public int cy;
  }

  [StructLayout(LayoutKind.Sequential, Pack = 1)]
  private struct BLENDFUNCTION {
    public byte BlendOp;
    public byte BlendFlags;
    public byte SourceConstantAlpha;
    public byte AlphaFormat;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MSG {
    public IntPtr hwnd;
    public uint message;
    public IntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public POINT pt;
  }

  private delegate IntPtr WndProcDelegate(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WNDCLASSEXW {
    public uint cbSize;
    public uint style;
    public WndProcDelegate lpfnWndProc;
    public int cbClsExtra;
    public int cbWndExtra;
    public IntPtr hInstance;
    public IntPtr hIcon;
    public IntPtr hCursor;
    public IntPtr hbrBackground;
    public string lpszMenuName;
    public string lpszClassName;
    public IntPtr hIconSm;
  }

  [DllImport("user32.dll")]
  private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

  [DllImport("user32.dll")]
  private static extern bool SetProcessDPIAware();

  [DllImport("kernel32.dll")]
  private static extern IntPtr GetModuleHandleW(string lpModuleName);

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentProcessId();

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr GetThreadDesktop(uint dwThreadId);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool CloseDesktop(IntPtr hDesktop);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern ushort RegisterClassExW(ref WNDCLASSEXW lpwcx);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateWindowExW(
    uint dwExStyle, string lpClassName, string lpWindowName, uint dwStyle,
    int x, int y, int nWidth, int nHeight, IntPtr hWndParent, IntPtr hMenu,
    IntPtr hInstance, IntPtr lpParam);

  [DllImport("user32.dll")]
  private static extern IntPtr DefWindowProcW(IntPtr hWnd, uint uMsg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern bool DestroyWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  [DllImport("user32.dll")]
  private static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

  [DllImport("user32.dll")]
  private static extern bool GetWindowDisplayAffinity(IntPtr hWnd, out uint dwAffinity);

  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
  private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
  private static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);

  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
  private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
  private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

  private static void AddExtendedStyle(IntPtr hWnd, uint styleFlag) {
    const int GWL_EXSTYLE = -20;
    if (IntPtr.Size == 8) {
      long cur = GetWindowLongPtr64(hWnd, GWL_EXSTYLE).ToInt64();
      SetWindowLongPtr64(hWnd, GWL_EXSTYLE, new IntPtr(cur | styleFlag));
    } else {
      int cur = GetWindowLong32(hWnd, GWL_EXSTYLE);
      SetWindowLong32(hWnd, GWL_EXSTYLE, cur | unchecked((int)styleFlag));
    }
  }

  [DllImport("user32.dll")]
  private static extern bool SystemParametersInfoW(uint uiAction, uint uiParam, out RECT pvParam, uint fWinIni);

  [DllImport("user32.dll")]
  private static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll")]
  private static extern IntPtr GetDC(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

  [DllImport("gdi32.dll")]
  private static extern IntPtr CreateCompatibleDC(IntPtr hDC);

  [DllImport("gdi32.dll")]
  private static extern bool DeleteDC(IntPtr hDC);

  [DllImport("gdi32.dll")]
  private static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);

  [DllImport("gdi32.dll")]
  private static extern bool DeleteObject(IntPtr hObject);

  [DllImport("gdi32.dll")]
  private static extern int GetDeviceCaps(IntPtr hdc, int nIndex);

  [DllImport("user32.dll")]
  private static extern bool UpdateLayeredWindow(
    IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize,
    IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, uint dwFlags);

  [DllImport("user32.dll")]
  private static extern UIntPtr SetTimer(IntPtr hWnd, UIntPtr nIDEvent, uint uElapse, IntPtr lpTimerFunc);

  [DllImport("user32.dll")]
  private static extern bool KillTimer(IntPtr hWnd, UIntPtr uIDEvent);

  [DllImport("user32.dll")]
  private static extern int GetMessageW(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

  [DllImport("user32.dll")]
  private static extern bool TranslateMessage(ref MSG lpMsg);

  [DllImport("user32.dll")]
  private static extern IntPtr DispatchMessageW(ref MSG lpMsg);

  [DllImport("user32.dll")]
  private static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern void PostQuitMessage(int nExitCode);

  private static WndProcDelegate _pinnedWndProc;
  private static readonly Stopwatch _clock = Stopwatch.StartNew();
  private static readonly ConcurrentQueue<Dictionary<string, string>> _queue = new ConcurrentQueue<Dictionary<string, string>>();
  private static IntPtr _msgHwnd = IntPtr.Zero;
  private static IntPtr _hudHwnd = IntPtr.Zero;
  private static bool _captureExcluded = false;
  private static volatile bool _shuttingDown = false;
  private static string _buildVer = "";
  private static string _pipeName = "";
  private static int _idleMs = 60000;
  private static long _lastActivityMs = 0;
  private static bool _animTimerOn = false;
  private static float _dpiScale = 1.0f;

  // HUD capsule state
  private static bool _hudVisible = false;
  private static double _hudOpacity = 0.0;
  private static string _hudText = "";
  private static string _hudMeta = "";
  private static string _hudTone = "ok";
  private static long _hudHideAtMs = 0;
  private static long _lastHudRenderMs = 0;
  private static int _hudLastW = 0;
  private static int _hudLastH = 0;

  private sealed class EffectItem {
    public string Kind; // "ripple" or "box"
    public IntPtr Hwnd;
    public int X;
    public int Y;
    public int Width;
    public int Height;
    public Color Color;
    public long StartMs;
    public int DurationMs;
  }

  private static readonly List<EffectItem> _effects = new List<EffectItem>();

  private static void EnableDpiAwareness() {
    try {
      SetProcessDpiAwarenessContext(new IntPtr(-4));
      return;
    } catch {}
    try {
      SetProcessDPIAware();
    } catch {}
  }

  private static float QueryDpiScale() {
    IntPtr dc = IntPtr.Zero;
    try {
      dc = GetDC(IntPtr.Zero);
      if (dc != IntPtr.Zero) {
        int dpi = GetDeviceCaps(dc, LOGPIXELSX);
        if (dpi >= 72 && dpi <= 480) return (float)dpi / 96.0f;
      }
    } catch {}
    finally {
      if (dc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, dc);
    }
    return 1.0f;
  }

  private static string GetDesktopName(IntPtr hDesktop) {
    if (hDesktop == IntPtr.Zero) return "";
    int needed = 0;
    var sb = new StringBuilder(128);
    if (!GetUserObjectInformationW(hDesktop, UOI_NAME, sb, sb.Capacity * 2, out needed)) {
      if (needed <= 0) return "";
      sb = new StringBuilder(needed / 2 + 2);
      if (!GetUserObjectInformationW(hDesktop, UOI_NAME, sb, sb.Capacity * 2, out needed)) return "";
    }
    return sb.ToString();
  }

  private static bool IsInteractiveDefaultDesktop() {
    string threadName = GetDesktopName(GetThreadDesktop(GetCurrentThreadId()));
    if (!string.Equals(threadName, "Default", StringComparison.OrdinalIgnoreCase)) {
      return false;
    }
    IntPtr inputDesk = IntPtr.Zero;
    try {
      inputDesk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
      if (inputDesk != IntPtr.Zero) {
        string inputName = GetDesktopName(inputDesk);
        if (!string.IsNullOrEmpty(inputName) && !string.Equals(inputName, "Default", StringComparison.OrdinalIgnoreCase)) {
          return false;
        }
      }
    } catch {}
    finally {
      if (inputDesk != IntPtr.Zero) CloseDesktop(inputDesk);
    }
    return true;
  }

  private static string JsonEscape(string s) {
    if (string.IsNullOrEmpty(s)) return "";
    var sb = new StringBuilder(s.Length + 8);
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == '\\') sb.Append("\\\\");
      else if (c == '"') sb.Append("\\\"");
      else if (c == '\n') sb.Append("\\n");
      else if (c == '\r') sb.Append("\\r");
      else if (c == '\t') sb.Append("\\t");
      else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
      else sb.Append(c);
    }
    return sb.ToString();
  }

  // Self-contained flat JSON object parser (C# 5, zero dependencies)
  private static Dictionary<string, string> ParseFlatJson(string json) {
    var map = new Dictionary<string, string>(StringComparer.Ordinal);
    if (string.IsNullOrEmpty(json)) return map;
    int i = 0;
    int n = json.Length;
    SkipWs(json, ref i, n);
    if (i >= n || json[i] != '{') return map;
    i++;
    while (i < n) {
      SkipWs(json, ref i, n);
      if (i >= n || json[i] == '}') break;
      if (json[i] != '"') break;
      string key = ReadJsonString(json, ref i, n);
      SkipWs(json, ref i, n);
      if (i >= n || json[i] != ':') break;
      i++;
      SkipWs(json, ref i, n);
      if (i >= n) break;
      string val;
      if (json[i] == '"') {
        val = ReadJsonString(json, ref i, n);
      } else {
        int start = i;
        while (i < n && json[i] != ',' && json[i] != '}' && !char.IsWhiteSpace(json[i])) i++;
        val = json.Substring(start, i - start);
        if (val == "null") val = "";
      }
      if (key != null) map[key] = val;
      SkipWs(json, ref i, n);
      if (i < n && json[i] == ',') {
        i++;
        continue;
      }
      if (i < n && json[i] == '}') break;
    }
    return map;
  }

  private static void SkipWs(string s, ref int i, int n) {
    while (i < n && char.IsWhiteSpace(s[i])) i++;
  }

  private static string ReadJsonString(string s, ref int i, int n) {
    if (i >= n || s[i] != '"') return null;
    i++;
    var sb = new StringBuilder();
    while (i < n) {
      char c = s[i++];
      if (c == '"') return sb.ToString();
      if (c == '\\' && i < n) {
        char e = s[i++];
        if (e == '"' || e == '\\' || e == '/') sb.Append(e);
        else if (e == 'b') sb.Append('\b');
        else if (e == 'f') sb.Append('\f');
        else if (e == 'n') sb.Append('\n');
        else if (e == 'r') sb.Append('\r');
        else if (e == 't') sb.Append('\t');
        else if (e == 'u' && i + 4 <= n) {
          string hex = s.Substring(i, 4);
          int code;
          if (int.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code)) {
            sb.Append((char)code);
            i += 4;
          }
        }
      } else {
        sb.Append(c);
      }
    }
    return sb.ToString();
  }

  private static string GetStr(Dictionary<string, string> d, string k, string fallback) {
    string v;
    return (d != null && d.TryGetValue(k, out v) && v != null) ? v : fallback;
  }

  private static int GetInt(Dictionary<string, string> d, string k, int fallback) {
    string v;
    int r;
    if (d != null && d.TryGetValue(k, out v) && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out r)) {
      return r;
    }
    return fallback;
  }

  private static bool HasInt(Dictionary<string, string> d, string k, out int val) {
    val = 0;
    string v;
    if (d != null && d.TryGetValue(k, out v) && !string.IsNullOrEmpty(v)) {
      return int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out val);
    }
    return false;
  }

  private static Color ParseHexColor(string hex, Color fallback) {
    if (string.IsNullOrEmpty(hex)) return fallback;
    string clean = hex.Trim();
    if (clean.StartsWith("#", StringComparison.Ordinal)) clean = clean.Substring(1);
    if (clean.Length != 6) return fallback;
    int val;
    if (!int.TryParse(clean, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out val)) return fallback;
    return Color.FromArgb(255, (val >> 16) & 0xFF, (val >> 8) & 0xFF, val & 0xFF);
  }

  private static Color ToneColor(string tone) {
    if (tone == "busy") return Color.FromArgb(255, 59, 130, 246);  // #3B82F6
    if (tone == "warn") return Color.FromArgb(255, 245, 158, 11);  // #F59E0B
    if (tone == "info") return Color.FromArgb(255, 6, 182, 212);   // #06B6D4
    return Color.FromArgb(255, 16, 185, 129);                      // #10B981
  }

  private static GraphicsPath CreateRoundedRect(RectangleF r, float radius) {
    float d = radius * 2.0f;
    if (d > r.Width) d = r.Width;
    if (d > r.Height) d = r.Height;
    if (d < 1.0f) d = 1.0f;
    var path = new GraphicsPath();
    path.AddArc(r.X, r.Y, d, d, 180, 90);
    path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
    path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    path.CloseFigure();
    return path;
  }

  private static Font CreateHudFont(float pxSize, FontStyle style) {
    try {
      return new Font("Microsoft YaHei UI", pxSize, style, GraphicsUnit.Pixel);
    } catch {
      return new Font(FontFamily.GenericSansSerif, pxSize, style, GraphicsUnit.Pixel);
    }
  }

  private static Font CreateMetaFont(float pxSize) {
    try {
      return new Font("Microsoft YaHei UI", pxSize, FontStyle.Regular, GraphicsUnit.Pixel);
    } catch {
      return new Font(FontFamily.GenericSansSerif, pxSize, FontStyle.Regular, GraphicsUnit.Pixel);
    }
  }

  private static int ClampAlpha(double v) {
    int r = (int)Math.Round(v);
    if (r < 0) return 0;
    if (r > 255) return 255;
    return r;
  }

  private static Size MeasureCapsuleSize(string text, string meta, float scale, out int maxTextW, out float metaW) {
    float padX = 16.0f * scale;
    float dotSpace = 17.0f * scale;
    float pillH = 38.0f * scale;
    float shadowPad = 14.0f * scale;
    float textPx = 13.5f * scale;
    float metaPx = 11.5f * scale;
    maxTextW = (int)Math.Round(460.0f * scale);
    metaW = 0.0f;

    using (var bmp = new Bitmap(8, 8, PixelFormat.Format32bppPArgb))
    using (var g = Graphics.FromImage(bmp)) {
      g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
      using (var fmt = new StringFormat(StringFormat.GenericTypographic)) {
        fmt.FormatFlags |= StringFormatFlags.NoWrap;
        using (var font = CreateHudFont(textPx, FontStyle.Regular)) {
          SizeF sz = g.MeasureString(text ?? "", font, 1000, fmt);
          int textW = (int)Math.Ceiling(Math.Min(sz.Width, maxTextW));
          if (!string.IsNullOrEmpty(meta)) {
            using (var mf = CreateMetaFont(metaPx)) {
              SizeF msz = g.MeasureString(meta, mf, 400, fmt);
              metaW = (float)Math.Ceiling(Math.Min(msz.Width, 180.0f * scale)) + 14.0f * scale;
            }
          }
          float gapMeta = metaW > 0 ? 10.0f * scale : 0.0f;
          float innerW = padX + dotSpace + textW + gapMeta + metaW + padX;
          float minW = 140.0f * scale;
          if (innerW < minW) innerW = minW;
          int totalW = (int)Math.Ceiling(innerW + shadowPad * 2.0f);
          int totalH = (int)Math.Ceiling(pillH + shadowPad * 2.0f);
          return new Size(totalW, totalH);
        }
      }
    }
  }

  private static void DrawCapsule(Graphics g, float x, float y, float w, float h, string text, string meta, string tone, float scale, double pulsePhase, double alphaFactor) {
    g.SmoothingMode = SmoothingMode.AntiAlias;
    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
    g.PixelOffsetMode = PixelOffsetMode.HighQuality;

    if (alphaFactor <= 0.01) return;
    float radius = h / 2.0f;
    var pillRect = new RectangleF(x, y, w, h);

    // 3-layer soft drop shadow
    for (int s = 3; s >= 1; s--) {
      float spread = s * 2.4f * scale;
      float offY = s * 1.9f * scale;
      int sa = ClampAlpha((22 + (3 - s) * 14) * alphaFactor);
      var sRect = new RectangleF(x - spread * 0.5f, y + offY - spread * 0.25f, w + spread, h + spread * 0.7f);
      using (var sp = CreateRoundedRect(sRect, (h + spread * 0.7f) * 0.5f))
      using (var sb = new SolidBrush(Color.FromArgb(sa, 0, 0, 0))) {
        g.FillPath(sb, sp);
      }
    }

    // Dark frosted Ego pill fill (#121216)
    using (var path = CreateRoundedRect(pillRect, radius)) {
      using (var bg = new LinearGradientBrush(
        new PointF(x, y),
        new PointF(x, y + h),
        Color.FromArgb(ClampAlpha(242 * alphaFactor), 26, 26, 33),
        Color.FromArgb(ClampAlpha(234 * alphaFactor), 15, 15, 19))) {
        g.FillPath(bg, path);
      }
      // Subtle top inner sheen
      using (var sheenPen = new Pen(Color.FromArgb(ClampAlpha(32 * alphaFactor), 255, 255, 255), Math.Max(1.0f, 1.0f * scale))) {
        g.SetClip(path);
        g.DrawLine(sheenPen, x + radius * 0.6f, y + 1.0f * scale, x + w - radius * 0.6f, y + 1.0f * scale);
        g.ResetClip();
      }
      // Crisp 1px light hairline border
      using (var border = new Pen(Color.FromArgb(ClampAlpha(44 * alphaFactor), 255, 255, 255), Math.Max(1.0f, 1.0f * scale))) {
        g.DrawPath(border, path);
      }
    }

    // Breathing glowing status dot
    Color dotCol = ToneColor(tone);
    double pulse = 0.5 + 0.5 * Math.Sin(pulsePhase * Math.PI * 2.0);
    float dotCx = x + 16.0f * scale + 3.5f * scale;
    float dotCy = y + h * 0.5f;
    float glowR = (7.2f + 2.2f * (float)pulse) * scale;
    using (var gp = new GraphicsPath()) {
      gp.AddEllipse(dotCx - glowR, dotCy - glowR, glowR * 2.0f, glowR * 2.0f);
      using (var pgb = new PathGradientBrush(gp)) {
        pgb.CenterColor = Color.FromArgb(ClampAlpha((95 + 65 * pulse) * alphaFactor), dotCol.R, dotCol.G, dotCol.B);
        pgb.SurroundColors = new Color[] { Color.FromArgb(0, dotCol.R, dotCol.G, dotCol.B) };
        g.FillPath(pgb, gp);
      }
    }
    float coreR = (3.6f + 0.45f * (float)pulse) * scale;
    using (var db = new SolidBrush(Color.FromArgb(ClampAlpha(255 * alphaFactor), dotCol.R, dotCol.G, dotCol.B))) {
      g.FillEllipse(db, dotCx - coreR, dotCy - coreR, coreR * 2.0f, coreR * 2.0f);
    }

    // Optional right meta badge
    float padX = 16.0f * scale;
    float metaW = 0.0f;
    if (!string.IsNullOrEmpty(meta)) {
      float metaPx = 11.5f * scale;
      using (var mf = CreateMetaFont(metaPx))
      using (var mfmt = new StringFormat(StringFormat.GenericTypographic)) {
        mfmt.FormatFlags |= StringFormatFlags.NoWrap;
        mfmt.Trimming = StringTrimming.EllipsisCharacter;
        SizeF msz = g.MeasureString(meta, mf, 400, mfmt);
        float innerMw = (float)Math.Ceiling(Math.Min(msz.Width, 180.0f * scale));
        metaW = innerMw + 14.0f * scale;
        float mh = 22.0f * scale;
        float mx = x + w - padX - metaW;
        float my = y + (h - mh) * 0.5f;
        var mr = new RectangleF(mx, my, metaW, mh);
        using (var mp = CreateRoundedRect(mr, 7.0f * scale))
        using (var mb = new SolidBrush(Color.FromArgb(ClampAlpha(28 * alphaFactor), 255, 255, 255)))
        using (var mborder = new Pen(Color.FromArgb(ClampAlpha(24 * alphaFactor), 255, 255, 255), Math.Max(0.8f, 0.8f * scale))) {
          g.FillPath(mb, mp);
          g.DrawPath(mborder, mp);
        }
        using (var mbrush = new SolidBrush(Color.FromArgb(ClampAlpha(220 * alphaFactor), 192, 192, 206))) {
          mfmt.Alignment = StringAlignment.Center;
          mfmt.LineAlignment = StringAlignment.Center;
          g.DrawString(meta, mf, mbrush, new RectangleF(mx, my - 0.5f * scale, metaW, mh), mfmt);
        }
      }
    }

    // Main message text
    float textLeft = x + padX + 17.0f * scale;
    float textRight = x + w - padX - (metaW > 0 ? metaW + 10.0f * scale : 0.0f);
    float textWidth = Math.Max(20.0f, textRight - textLeft);
    using (var font = CreateHudFont(13.5f * scale, FontStyle.Regular))
    using (var tbrush = new SolidBrush(Color.FromArgb(ClampAlpha(248 * alphaFactor), 244, 244, 247)))
    using (var fmt = new StringFormat(StringFormat.GenericTypographic)) {
      fmt.FormatFlags |= StringFormatFlags.NoWrap;
      fmt.Trimming = StringTrimming.EllipsisCharacter;
      fmt.LineAlignment = StringAlignment.Center;
      g.DrawString(text ?? "", font, tbrush, new RectangleF(textLeft, y - 0.5f * scale, textWidth, h), fmt);
    }
  }

  private static void DrawConcentricRipple(Graphics g, float cx, float cy, float maxRadius, Color baseColor, double progress) {
    g.SmoothingMode = SmoothingMode.AntiAlias;
    if (progress < 0.0) progress = 0.0;
    if (progress > 1.0) progress = 1.0;

    // Ease-out quart for snappy physical water wave
    double ease = 1.0 - Math.Pow(1.0 - progress, 3.0);
    float r1 = (float)(maxRadius * (0.16 + 0.78 * ease));
    double a1 = Math.Pow(1.0 - progress, 1.35);

    // Inner radial wash
    if (a1 > 0.02 && r1 > 2.0f) {
      using (var wp = new GraphicsPath()) {
        wp.AddEllipse(cx - r1, cy - r1, r1 * 2.0f, r1 * 2.0f);
        using (var pgb = new PathGradientBrush(wp)) {
          pgb.CenterColor = Color.FromArgb(ClampAlpha(68 * a1), baseColor.R, baseColor.G, baseColor.B);
          pgb.SurroundColors = new Color[] { Color.FromArgb(0, baseColor.R, baseColor.G, baseColor.B) };
          g.FillPath(pgb, wp);
        }
      }
    }

    // Outer primary ring
    float w1 = (float)(3.2 - 1.7 * progress);
    if (a1 > 0.01 && r1 > 1.5f) {
      using (var glowPen = new Pen(Color.FromArgb(ClampAlpha(80 * a1), baseColor.R, baseColor.G, baseColor.B), w1 + 3.2f)) {
        g.DrawEllipse(glowPen, cx - r1, cy - r1, r1 * 2.0f, r1 * 2.0f);
      }
      using (var pen1 = new Pen(Color.FromArgb(ClampAlpha(235 * a1), baseColor.R, baseColor.G, baseColor.B), w1)) {
        g.DrawEllipse(pen1, cx - r1, cy - r1, r1 * 2.0f, r1 * 2.0f);
      }
    }

    // Secondary delayed cyan wave (#38BDF8)
    double p2 = (progress - 0.14) / 0.86;
    if (p2 > 0.0 && p2 < 1.0) {
      double ease2 = 1.0 - Math.Pow(1.0 - p2, 2.4);
      float r2 = (float)(maxRadius * (0.12 + 0.56 * ease2));
      double a2 = Math.Sin(p2 * Math.PI) * 0.85 * (1.0 - p2 * 0.35);
      using (var pen2 = new Pen(Color.FromArgb(ClampAlpha(205 * a2), 56, 189, 248), 1.8f)) {
        g.DrawEllipse(pen2, cx - r2, cy - r2, r2 * 2.0f, r2 * 2.0f);
      }
    }

    // Bright center touch dot fading rapidly
    double dotFade = Math.Max(0.0, 1.0 - progress * 1.65);
    if (dotFade > 0.02) {
      float dotR = (float)(5.2 * (0.65 + 0.35 * dotFade));
      using (var gbr = new SolidBrush(Color.FromArgb(ClampAlpha(140 * dotFade), baseColor.R, baseColor.G, baseColor.B))) {
        g.FillEllipse(gbr, cx - dotR * 1.9f, cy - dotR * 1.9f, dotR * 3.8f, dotR * 3.8f);
      }
      using (var cbr = new SolidBrush(Color.FromArgb(ClampAlpha(245 * dotFade), 255, 255, 255))) {
        g.FillEllipse(cbr, cx - dotR, cy - dotR, dotR * 2.0f, dotR * 2.0f);
      }
    }
  }

  private static void DrawTargetBox(Graphics g, float x, float y, float w, float h, Color color, double progress, float scale) {
    g.SmoothingMode = SmoothingMode.AntiAlias;
    double alpha = progress < 0.25 ? 1.0 : Math.Pow(1.0 - (progress - 0.25) / 0.75, 1.3);
    if (alpha <= 0.01) return;
    float radius = 6.0f * scale;
    var r = new RectangleF(x, y, w, h);
    using (var p = CreateRoundedRect(r, radius)) {
      using (var fill = new SolidBrush(Color.FromArgb(ClampAlpha(26 * alpha), color.R, color.G, color.B))) {
        g.FillPath(fill, p);
      }
      using (var halo = new Pen(Color.FromArgb(ClampAlpha(75 * alpha), color.R, color.G, color.B), 4.2f * scale)) {
        g.DrawPath(halo, p);
      }
      using (var border = new Pen(Color.FromArgb(ClampAlpha(225 * alpha), color.R, color.G, color.B), 1.9f * scale)) {
        g.DrawPath(border, p);
      }
    }
  }

  private static void PushLayeredBitmap(IntPtr hwnd, Bitmap bmp, int dstX, int dstY) {
    IntPtr screenDc = IntPtr.Zero;
    IntPtr memDc = IntPtr.Zero;
    IntPtr hBmp = IntPtr.Zero;
    IntPtr oldBmp = IntPtr.Zero;
    try {
      screenDc = GetDC(IntPtr.Zero);
      memDc = CreateCompatibleDC(screenDc);
      hBmp = bmp.GetHbitmap(Color.FromArgb(0));
      oldBmp = SelectObject(memDc, hBmp);
      var dstPt = new POINT { X = dstX, Y = dstY };
      var winSz = new SIZE { cx = bmp.Width, cy = bmp.Height };
      var srcPt = new POINT { X = 0, Y = 0 };
      var blend = new BLENDFUNCTION {
        BlendOp = AC_SRC_OVER,
        BlendFlags = 0,
        SourceConstantAlpha = 255,
        AlphaFormat = AC_SRC_ALPHA
      };
      UpdateLayeredWindow(hwnd, screenDc, ref dstPt, ref winSz, memDc, ref srcPt, 0, ref blend, ULW_ALPHA);
    } finally {
      if (oldBmp != IntPtr.Zero) SelectObject(memDc, oldBmp);
      if (hBmp != IntPtr.Zero) DeleteObject(hBmp);
      if (memDc != IntPtr.Zero) DeleteDC(memDc);
      if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
    }
  }

  private static IntPtr CreateOverlayWindow(int x, int y, int w, int h) {
    // On Windows 10, SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) fails with ERROR_NOT_ENOUGH_MEMORY
    // when WS_EX_LAYERED is already set at CreateWindowExW time. Apply affinity first, then add WS_EX_LAYERED.
    IntPtr hwnd = CreateWindowExW(
      WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
      "Static",
      "",
      WS_POPUP,
      x, y, w, h,
      IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero
    );
    if (hwnd != IntPtr.Zero) {
      bool ok = false;
      uint aff = 0;
      try {
        ok = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
        if (ok) {
          GetWindowDisplayAffinity(hwnd, out aff);
          ok = (aff == WDA_EXCLUDEFROMCAPTURE);
        }
      } catch {}
      try {
        AddExtendedStyle(hwnd, WS_EX_LAYERED);
      } catch {}
      if (hwnd == _hudHwnd || _hudHwnd == IntPtr.Zero) {
        _captureExcluded = ok;
      }
    }
    return hwnd;
  }

  private static void RenderHudFrame(long nowMs) {
    if (_hudHwnd == IntPtr.Zero || string.IsNullOrEmpty(_hudText) || _hudOpacity <= 0.01) return;
    int maxTextW;
    float metaW;
    Size totalSz = MeasureCapsuleSize(_hudText, _hudMeta, _dpiScale, out maxTextW, out metaW);
    float shadowPad = 14.0f * _dpiScale;
    float pillW = totalSz.Width - shadowPad * 2.0f;
    float pillH = totalSz.Height - shadowPad * 2.0f;

    RECT wa;
    if (!SystemParametersInfoW(SPI_GETWORKAREA, 0, out wa, 0)) {
      wa = new RECT { Left = 0, Top = 0, Right = GetSystemMetrics(0), Bottom = GetSystemMetrics(1) - 48 };
    }
    int dstX = wa.Left + (wa.Right - wa.Left - totalSz.Width) / 2;
    int slideOffset = (int)Math.Round((1.0 - _hudOpacity) * 10.0 * _dpiScale);
    int dstY = wa.Bottom - totalSz.Height - (int)Math.Round(10.0 * _dpiScale) + slideOffset;

    double pulsePhase = (nowMs % 1800) / 1800.0;
    using (var bmp = new Bitmap(totalSz.Width, totalSz.Height, PixelFormat.Format32bppPArgb))
    using (var g = Graphics.FromImage(bmp)) {
      g.Clear(Color.Transparent);
      DrawCapsule(g, shadowPad, shadowPad, pillW, pillH, _hudText, _hudMeta, _hudTone, _dpiScale, pulsePhase, _hudOpacity);
      PushLayeredBitmap(_hudHwnd, bmp, dstX, dstY);
    }
    try {
      uint curAff = 0;
      if (GetWindowDisplayAffinity(_hudHwnd, out curAff)) {
        _captureExcluded = (curAff == WDA_EXCLUDEFROMCAPTURE);
      }
    } catch {}
    if (totalSz.Width != _hudLastW || totalSz.Height != _hudLastH) {
      _hudLastW = totalSz.Width;
      _hudLastH = totalSz.Height;
    }
    SetWindowPos(_hudHwnd, HWND_TOPMOST, dstX, dstY, totalSz.Width, totalSz.Height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    _lastHudRenderMs = nowMs;
  }

  private static void RenderEffectFrame(EffectItem fx, long nowMs) {
    if (fx.Hwnd == IntPtr.Zero) return;
    double p = (double)(nowMs - fx.StartMs) / Math.Max(80, fx.DurationMs);
    if (p < 0.0) p = 0.0;
    if (p > 1.0) p = 1.0;

    if (fx.Kind == "ripple") {
      int size = (int)Math.Round(156.0f * _dpiScale);
      int dstX = fx.X - size / 2;
      int dstY = fx.Y - size / 2;
      using (var bmp = new Bitmap(size, size, PixelFormat.Format32bppPArgb))
      using (var g = Graphics.FromImage(bmp)) {
        g.Clear(Color.Transparent);
        DrawConcentricRipple(g, size / 2.0f, size / 2.0f, size * 0.48f, fx.Color, p);
        PushLayeredBitmap(fx.Hwnd, bmp, dstX, dstY);
      }
      SetWindowPos(fx.Hwnd, HWND_TOPMOST, dstX, dstY, size, size, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    } else if (fx.Kind == "box") {
      int pad = (int)Math.Round(10.0f * _dpiScale);
      int bw = Math.Max(12, fx.Width);
      int bh = Math.Max(12, fx.Height);
      int totalW = bw + pad * 2;
      int totalH = bh + pad * 2;
      int dstX = fx.X - pad;
      int dstY = fx.Y - pad;
      using (var bmp = new Bitmap(totalW, totalH, PixelFormat.Format32bppPArgb))
      using (var g = Graphics.FromImage(bmp)) {
        g.Clear(Color.Transparent);
        DrawTargetBox(g, pad, pad, bw, bh, fx.Color, p, _dpiScale);
        PushLayeredBitmap(fx.Hwnd, bmp, dstX, dstY);
      }
      SetWindowPos(fx.Hwnd, HWND_TOPMOST, dstX, dstY, totalW, totalH, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }
  }

  private static void EnsureAnimTimer(bool enable) {
    if (_msgHwnd == IntPtr.Zero) return;
    if (enable && !_animTimerOn) {
      SetTimer(_msgHwnd, TIMER_ANIM, 16, IntPtr.Zero);
      _animTimerOn = true;
    } else if (!enable && _animTimerOn) {
      KillTimer(_msgHwnd, TIMER_ANIM);
      _animTimerOn = false;
    }
  }

  private static void SpawnEffect(EffectItem fx) {
    while (_effects.Count >= MAX_EFFECTS) {
      EffectItem oldest = _effects[0];
      _effects.RemoveAt(0);
      if (oldest.Hwnd != IntPtr.Zero) DestroyWindow(oldest.Hwnd);
    }
    fx.Hwnd = CreateOverlayWindow(fx.X, fx.Y, 16, 16);
    if (fx.Hwnd == IntPtr.Zero) return;
    fx.StartMs = _clock.ElapsedMilliseconds;
    _effects.Add(fx);
    RenderEffectFrame(fx, fx.StartMs);
    ShowWindow(fx.Hwnd, SW_SHOWNOACTIVATE);
    EnsureAnimTimer(true);
  }

  private static void ApplyEvent(Dictionary<string, string> msg) {
    if (msg == null) return;
    string ver = GetStr(msg, "ver", "");
    if (!string.IsNullOrEmpty(ver) && !string.IsNullOrEmpty(_buildVer) && !string.Equals(ver, _buildVer, StringComparison.Ordinal)) {
      _shuttingDown = true;
      PostQuitMessage(0);
      return;
    }
    string cmd = GetStr(msg, "cmd", "event");
    long now = _clock.ElapsedMilliseconds;
    _lastActivityMs = now;

    if (cmd == "quit") {
      _shuttingDown = true;
      PostQuitMessage(0);
      return;
    }
    if (cmd == "hide") {
      _hudVisible = false;
      _hudHideAtMs = now;
      EnsureAnimTimer(true);
      return;
    }

    string text = GetStr(msg, "text", "");
    if (!string.IsNullOrEmpty(text)) {
      _hudText = text;
      _hudMeta = GetStr(msg, "meta", "");
      _hudTone = GetStr(msg, "tone", "ok");
      int dur = GetInt(msg, "durationMs", 3500);
      if (dur < 300) dur = 300;
      if (dur > 30000) dur = 30000;
      _hudHideAtMs = now + dur;
      _hudVisible = true;
      if (_hudOpacity < 0.15) _hudOpacity = 0.25;
      RenderHudFrame(now);
      ShowWindow(_hudHwnd, SW_SHOWNOACTIVATE);
      EnsureAnimTimer(true);
    }

    int rx, ry;
    if (HasInt(msg, "rx", out rx) && HasInt(msg, "ry", out ry)) {
      int rDur = GetInt(msg, "rDur", 680);
      if (rDur < 180) rDur = 180;
      if (rDur > 2000) rDur = 2000;
      Color rc = ParseHexColor(GetStr(msg, "rColor", "#10B981"), Color.FromArgb(255, 16, 185, 129));
      SpawnEffect(new EffectItem { Kind = "ripple", X = rx, Y = ry, Color = rc, DurationMs = rDur });
    }

    int bx, by, bw, bh;
    if (HasInt(msg, "bx", out bx) && HasInt(msg, "by", out by) && HasInt(msg, "bw", out bw) && HasInt(msg, "bh", out bh) && bw > 2 && bh > 2) {
      int bDur = GetInt(msg, "bDur", 700);
      if (bDur < 180) bDur = 180;
      if (bDur > 2500) bDur = 2500;
      Color bc = ParseHexColor(GetStr(msg, "bColor", "#10B981"), Color.FromArgb(255, 16, 185, 129));
      SpawnEffect(new EffectItem { Kind = "box", X = bx, Y = by, Width = bw, Height = bh, Color = bc, DurationMs = bDur });
    }
  }

  private static void DrainQueue() {
    Dictionary<string, string> msg;
    while (_queue.TryDequeue(out msg)) {
      try { ApplyEvent(msg); } catch {}
    }
  }

  private static void TickAnimation() {
    long now = _clock.ElapsedMilliseconds;
    bool hudActive = false;

    if (_hudVisible && now >= _hudHideAtMs) {
      _hudVisible = false;
    }
    if (_hudVisible) {
      if (_hudOpacity < 1.0) {
        _hudOpacity = Math.Min(1.0, _hudOpacity + 0.16);
      }
      hudActive = true;
      RenderHudFrame(now);
    } else if (_hudOpacity > 0.0) {
      _hudOpacity = Math.Max(0.0, _hudOpacity - 0.11);
      if (_hudOpacity <= 0.01) {
        _hudOpacity = 0.0;
        if (_hudHwnd != IntPtr.Zero) ShowWindow(_hudHwnd, SW_HIDE);
      } else {
        hudActive = true;
        RenderHudFrame(now);
      }
    }

    for (int i = _effects.Count - 1; i >= 0; i--) {
      EffectItem fx = _effects[i];
      if (now - fx.StartMs >= fx.DurationMs) {
        if (fx.Hwnd != IntPtr.Zero) DestroyWindow(fx.Hwnd);
        _effects.RemoveAt(i);
      } else {
        RenderEffectFrame(fx, now);
      }
    }

    if (!hudActive && _effects.Count == 0) {
      EnsureAnimTimer(false);
    } else {
      _lastActivityMs = now;
    }
  }

  private static IntPtr HostWndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam) {
    if (msg == WM_APP_WAKE) {
      DrainQueue();
      return IntPtr.Zero;
    }
    if (msg == WM_APP_QUIT) {
      _shuttingDown = true;
      PostQuitMessage(0);
      return IntPtr.Zero;
    }
    if (msg == WM_TIMER) {
      long timerId = wParam.ToInt64();
      if (timerId == 1) {
        TickAnimation();
      } else if (timerId == 2) {
        if (!_hudVisible && _hudOpacity <= 0.0 && _effects.Count == 0) {
          if (_clock.ElapsedMilliseconds - _lastActivityMs >= _idleMs) {
            _shuttingDown = true;
            PostQuitMessage(0);
          }
        }
      }
      return IntPtr.Zero;
    }
    if (msg == WM_DESTROY) {
      PostQuitMessage(0);
      return IntPtr.Zero;
    }
    return DefWindowProcW(hWnd, msg, wParam, lParam);
  }

  private static void PipeListenerLoop() {
    while (!_shuttingDown) {
      NamedPipeServerStream server = null;
      try {
        server = new NamedPipeServerStream(
          _pipeName,
          PipeDirection.InOut,
          4,
          PipeTransmissionMode.Byte,
          PipeOptions.None
        );
        server.WaitForConnection();
        var reader = new StreamReader(server, Encoding.UTF8, false, 4096, true);
        string line = reader.ReadLine();
        if (!string.IsNullOrEmpty(line)) {
          var parsed = ParseFlatJson(line);
          string cmd = GetStr(parsed, "cmd", "event");
          if (cmd == "ping") {
            string resp = "{\"ok\":true,\"pid\":" + GetCurrentProcessId().ToString(CultureInfo.InvariantCulture)
              + ",\"ver\":\"" + JsonEscape(_buildVer)
              + "\",\"captureExcluded\":" + (_captureExcluded ? "true" : "false")
              + ",\"hudVisible\":" + (_hudVisible ? "true" : "false")
              + ",\"activeEffects\":" + _effects.Count.ToString(CultureInfo.InvariantCulture)
              + "}\n";
            byte[] buf = Encoding.UTF8.GetBytes(resp);
            server.Write(buf, 0, buf.Length);
            server.Flush();
          } else {
            _queue.Enqueue(parsed);
            if (_msgHwnd != IntPtr.Zero) {
              PostMessageW(_msgHwnd, WM_APP_WAKE, IntPtr.Zero, IntPtr.Zero);
            }
            if (cmd == "quit") {
              break;
            }
          }
        }
      } catch {
        if (_shuttingDown) break;
        Thread.Sleep(50);
      } finally {
        if (server != null) {
          try { server.Dispose(); } catch {}
        }
      }
    }
  }

  private static int RunDaemon(string[] args) {
    if (args.Length < 3) {
      return 1;
    }
    _pipeName = args[1];
    _buildVer = args[2];
    string initJson = null;
    for (int i = 3; i < args.Length; i++) {
      if (args[i] == "--init-b64" && i + 1 < args.Length) {
        try {
          initJson = Encoding.UTF8.GetString(Convert.FromBase64String(args[++i]));
        } catch {}
      } else if (args[i] == "--idle-ms" && i + 1 < args.Length) {
        int v;
        if (int.TryParse(args[++i], NumberStyles.Integer, CultureInfo.InvariantCulture, out v) && v >= 1000 && v <= 600000) {
          _idleMs = v;
        }
      }
    }

    if (!IsInteractiveDefaultDesktop()) {
      return 0;
    }

    bool createdNew = false;
    Mutex mutex = null;
    try {
      mutex = new Mutex(true, "Local\\ABB_DesktopHud_" + _pipeName, out createdNew);
    } catch {
      return 0;
    }
    if (!createdNew) {
      // Already running; forward init event over the existing pipe if present
      if (!string.IsNullOrEmpty(initJson)) {
        try {
          using (var client = new NamedPipeClientStream(".", _pipeName, PipeDirection.Out)) {
            client.Connect(250);
            byte[] data = Encoding.UTF8.GetBytes(initJson + "\n");
            client.Write(data, 0, data.Length);
            client.Flush();
          }
        } catch {}
      }
      mutex.Dispose();
      return 0;
    }

    try {
      EnableDpiAwareness();
      _dpiScale = QueryDpiScale();
      _lastActivityMs = _clock.ElapsedMilliseconds;

      _pinnedWndProc = new WndProcDelegate(HostWndProc);
      string clsName = "ABB_DesktopHudHost_" + GetCurrentProcessId().ToString(CultureInfo.InvariantCulture);
      var wc = new WNDCLASSEXW {
        cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEXW)),
        lpfnWndProc = _pinnedWndProc,
        hInstance = GetModuleHandleW(null),
        lpszClassName = clsName
      };
      RegisterClassExW(ref wc);
      _msgHwnd = CreateWindowExW(0, clsName, "", 0, 0, 0, 0, 0, HWND_MESSAGE, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
      _hudHwnd = CreateOverlayWindow(0, 0, 10, 10);
      SetTimer(_msgHwnd, TIMER_IDLE, 2000, IntPtr.Zero);

      if (!string.IsNullOrEmpty(initJson)) {
        var initMsg = ParseFlatJson(initJson);
        ApplyEvent(initMsg);
      }

      var pipeThread = new Thread(PipeListenerLoop);
      pipeThread.IsBackground = true;
      pipeThread.Start();

      MSG msg;
      while (GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0) {
        TranslateMessage(ref msg);
        DispatchMessageW(ref msg);
      }

      _shuttingDown = true;
      EnsureAnimTimer(false);
      for (int i = 0; i < _effects.Count; i++) {
        if (_effects[i].Hwnd != IntPtr.Zero) DestroyWindow(_effects[i].Hwnd);
      }
      _effects.Clear();
      if (_hudHwnd != IntPtr.Zero) DestroyWindow(_hudHwnd);
      if (_msgHwnd != IntPtr.Zero) DestroyWindow(_msgHwnd);
      return 0;
    } finally {
      try { mutex.ReleaseMutex(); } catch {}
      mutex.Dispose();
    }
  }

  private static int RunRenderPreview(string outPath) {
    const int W = 920;
    const int H = 340;
    using (var bmp = new Bitmap(W, H, PixelFormat.Format32bppArgb))
    using (var g = Graphics.FromImage(bmp)) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;

      // Split light / dark backdrop to prove pill readability on both themes
      using (var leftBg = new LinearGradientBrush(new Point(0, 0), new Point(0, H), Color.FromArgb(245, 246, 250), Color.FromArgb(228, 232, 240))) {
        g.FillRectangle(leftBg, 0, 0, 560, H);
      }
      using (var rightBg = new LinearGradientBrush(new Point(560, 0), new Point(W, H), Color.FromArgb(24, 24, 30), Color.FromArgb(14, 15, 20))) {
        g.FillRectangle(rightBg, 560, 0, W - 560, H);
      }
      // Subtle grid lines on light side
      using (var gridPen = new Pen(Color.FromArgb(18, 15, 23, 42), 1f)) {
        for (int gx = 40; gx < 560; gx += 40) g.DrawLine(gridPen, gx, 0, gx, H);
        for (int gy = 40; gy < H; gy += 40) g.DrawLine(gridPen, 0, gy, 560, gy);
      }
      using (var sep = new Pen(Color.FromArgb(70, 148, 163, 184), 1f)) {
        g.DrawLine(sep, 560, 0, 560, H);
      }

      // Section labels
      using (var lblFont = CreateMetaFont(12f))
      using (var lBrush = new SolidBrush(Color.FromArgb(160, 51, 65, 85)))
      using (var dBrush = new SolidBrush(Color.FromArgb(180, 161, 161, 170))) {
        g.DrawString("DESKTOP EGO HUD · LIGHT BACKDROP (WDA_EXCLUDEFROMCAPTURE)", lblFont, lBrush, 28, 20);
        g.DrawString("CLICK RIPPLE & TARGET BOX", lblFont, dBrush, 588, 20);
      }

      // 3 capsule states on light backdrop
      int mt;
      float mw;
      Size s1 = MeasureCapsuleSize("微信 · 正在切至「文件传输助手」", "切换会话", 1.15f, out mt, out mw);
      DrawCapsule(g, 28, 62, s1.Width - 32, 44, "微信 · 正在切至「文件传输助手」", "切换会话", "busy", 1.15f, 0.25, 1.0);

      Size s2 = MeasureCapsuleSize("微信 · 已发送 1 条消息", "文件传输助手", 1.15f, out mt, out mw);
      DrawCapsule(g, 28, 134, s2.Width - 32, 44, "微信 · 已发送 1 条消息", "文件传输助手", "ok", 1.15f, 0.0, 1.0);

      Size s3 = MeasureCapsuleSize("已暂停 · 检测到人工键鼠接管，剩余步骤已中止", "已交还控制权", 1.10f, out mt, out mw);
      DrawCapsule(g, 28, 206, Math.Min(500, s3.Width - 30), 42, "已暂停 · 检测到人工键鼠接管，剩余步骤已中止", "已交还控制权", "warn", 1.10f, 0.5, 1.0);

      // Right side: simulated button + target highlight box + concentric ripple
      var btnRect = new RectangleF(620, 108, 236, 76);
      using (var bp = CreateRoundedRect(btnRect, 8f))
      using (var bb = new SolidBrush(Color.FromArgb(40, 42, 54))) {
        g.FillPath(bb, bp);
      }
      using (var bf = CreateHudFont(14f, FontStyle.Regular))
      using (var bbrush = new SolidBrush(Color.FromArgb(228, 228, 235)))
      using (var bfmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center }) {
        g.DrawString("发送消息 (Enter)", bf, bbrush, btnRect, bfmt);
      }
      DrawTargetBox(g, btnRect.X, btnRect.Y, btnRect.Width, btnRect.Height, Color.FromArgb(255, 16, 185, 129), 0.12, 1.1f);
      DrawConcentricRipple(g, 738, 146, 86, Color.FromArgb(255, 16, 185, 129), 0.36);

      // Second ripple (background-post cyan)
      DrawConcentricRipple(g, 738, 268, 56, Color.FromArgb(255, 6, 182, 212), 0.28);
      using (var sf = CreateMetaFont(11.5f))
      using (var sbr = new SolidBrush(Color.FromArgb(180, 148, 163, 184))) {
        g.DrawString("后台无感投递波纹 (#06B6D4)", sf, sbr, 650, 304);
      }

      string full = Path.GetFullPath(outPath);
      string dir = Path.GetDirectoryName(full);
      if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
      bmp.Save(full, ImageFormat.Png);
      try { Console.Out.WriteLine("{\"ok\":true,\"path\":\"" + JsonEscape(full) + "\",\"width\":" + W + ",\"height\":" + H + "}"); } catch {}
      return 0;
    }
  }

  public static int Main(string[] args) {
    try { Console.OutputEncoding = new UTF8Encoding(false); } catch {}
    if (args.Length == 0) {
      try { Console.Out.WriteLine("{\"ok\":false,\"code\":\"INVALID_ARGS\",\"message\":\"Subcommand required\"}"); } catch {}
      return 1;
    }
    string sub = args[0];
    if (sub == "daemon") return RunDaemon(args);
    if (sub == "render-preview") {
      if (args.Length < 2) return 1;
      return RunRenderPreview(args[1]);
    }
    try { Console.Out.WriteLine("{\"ok\":false,\"code\":\"INVALID_ARGS\",\"message\":\"Unknown subcommand\"}"); } catch {}
    return 1;
  }
}
`;

const BUILD_HASH = crypto.createHash('sha256').update(HUD_CSHARP_SOURCE).digest('hex').slice(0, 12);
let cachedHudExe = null;
let lastSpawnAttemptAt = 0;

function helpersDir(env = process.env) {
  const base = env.LOCALAPPDATA
    ? path.join(env.LOCALAPPDATA, 'AgentBrowserBridge', 'helpers')
    : path.join(os.tmpdir(), 'abb-helpers');
  return base;
}

function getDesktopHudPipeName(env = process.env) {
  let userToken = env.USERNAME || env.USER || 'default';
  try {
    userToken = os.userInfo().username || userToken;
  } catch {}
  const hash = crypto.createHash('sha256').update(String(userToken).toLowerCase()).digest('hex').slice(0, 8);
  return `abb-desktop-hud-v1-${hash}`;
}

function isDesktopHudEnabled(options = {}, env = process.env) {
  if (process.platform !== 'win32') return false;
  if (options.force === true) return true;
  if (options.hud === false) return false;
  if (env.ABB_DESKTOP_HUD === '0' || env.ABB_DESKTOP_HUD === 'false') return false;
  if (env.BROWSER_BRIDGE_HUD === '0' || env.BROWSER_BRIDGE_HUD === 'false') return false;
  if (env.NODE_TEST_CONTEXT) return false;
  return true;
}

function findCscCompiler(env = process.env) {
  const windir = env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const csc of candidates) {
    if (fs.existsSync(csc)) return csc;
  }
  return null;
}

function ensureDesktopHudCompiled(env = process.env) {
  if (process.platform !== 'win32') {
    throw new Error('Desktop HUD is only supported on win32');
  }
  if (cachedHudExe && fs.existsSync(cachedHudExe)) return cachedHudExe;

  const dir = helpersDir(env);
  fs.mkdirSync(dir, { recursive: true });
  const targetExe = path.join(dir, `abb-desktop-hud-${BUILD_HASH}.exe`);
  if (fs.existsSync(targetExe)) {
    cachedHudExe = targetExe;
    return targetExe;
  }

  const csc = findCscCompiler(env);
  if (!csc) {
    throw new Error('Microsoft .NET Framework v4.0 csc.exe was not found');
  }

  const unique = `${process.pid}-${Date.now()}`;
  const tempCs = path.join(dir, `abb-desktop-hud-${BUILD_HASH}-${unique}.cs`);
  const tempExe = path.join(dir, `abb-desktop-hud-${BUILD_HASH}-${unique}.exe`);
  fs.writeFileSync(tempCs, HUD_CSHARP_SOURCE, 'utf8');
  try {
    execFileSync(
      csc,
      [
        '/nologo',
        '/optimize+',
        '/target:winexe',
        `/out:${tempExe}`,
        '/r:System.dll',
        '/r:System.Core.dll',
        '/r:System.Drawing.dll',
        tempCs,
      ],
      {
        encoding: 'utf8',
        timeout: 20000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    try {
      fs.renameSync(tempExe, targetExe);
    } catch (renameErr) {
      if (!fs.existsSync(targetExe)) throw renameErr;
    }
    cachedHudExe = targetExe;
    return targetExe;
  } finally {
    try { fs.unlinkSync(tempCs); } catch {}
    try { if (fs.existsSync(tempExe)) fs.unlinkSync(tempExe); } catch {}
  }
}

function serializeWireEvent(payload = {}, buildVer = BUILD_HASH) {
  const wire = {
    cmd: payload.cmd || 'event',
    ver: buildVer,
  };
  if (typeof payload.text === 'string' && payload.text.trim()) {
    wire.text = payload.text.trim().slice(0, 120);
  }
  if (typeof payload.meta === 'string' && payload.meta.trim()) {
    wire.meta = payload.meta.trim().slice(0, 40);
  }
  if (payload.tone && ['ok', 'busy', 'warn', 'info'].includes(payload.tone)) {
    wire.tone = payload.tone;
  }
  if (Number.isFinite(payload.durationMs)) {
    wire.durationMs = Math.max(300, Math.min(30000, Math.round(payload.durationMs)));
  }
  if (payload.ripple && Number.isFinite(payload.ripple.x) && Number.isFinite(payload.ripple.y)) {
    wire.rx = Math.round(payload.ripple.x);
    wire.ry = Math.round(payload.ripple.y);
    if (typeof payload.ripple.color === 'string' && /^#?[0-9a-fA-F]{6}$/.test(payload.ripple.color.trim())) {
      const hex = payload.ripple.color.trim().replace(/^#/, '').toUpperCase();
      wire.rColor = `#${hex}`;
    }
    if (Number.isFinite(payload.ripple.durationMs)) {
      wire.rDur = Math.max(180, Math.min(2000, Math.round(payload.ripple.durationMs)));
    }
  }
  const rect = payload.rect;
  if (rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 2 && rect.height > 2) {
    wire.bx = Math.round(rect.x);
    wire.by = Math.round(rect.y);
    wire.bw = Math.round(rect.width);
    wire.bh = Math.round(rect.height);
    if (typeof rect.color === 'string' && /^#?[0-9a-fA-F]{6}$/.test(rect.color.trim())) {
      const hex = rect.color.trim().replace(/^#/, '').toUpperCase();
      wire.bColor = `#${hex}`;
    }
    if (Number.isFinite(rect.durationMs)) {
      wire.bDur = Math.max(180, Math.min(2500, Math.round(rect.durationMs)));
    }
  }
  return wire;
}

function sendPipeLine(pipeName, jsonLine, onMissing) {
  const pipePath = `\\\\.\\pipe\\${pipeName}`;
  try {
    const sock = net.createConnection(pipePath);
    let handled = false;
    sock.setTimeout(350);
    sock.once('connect', () => {
      try {
        sock.end(`${jsonLine}\n`, 'utf8');
      } catch {}
    });
    sock.once('timeout', () => {
      try { sock.destroy(); } catch {}
    });
    sock.once('error', (err) => {
      try { sock.destroy(); } catch {}
      if (!handled && onMissing && (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED')) {
        handled = true;
        onMissing();
      }
    });
    sock.unref();
    return true;
  } catch {
    return false;
  }
}

function spawnHudDaemon(pipeName, initJson, options = {}) {
  const now = Date.now();
  if (now - lastSpawnAttemptAt < 400) return false;
  lastSpawnAttemptAt = now;
  let exe;
  try {
    exe = ensureDesktopHudCompiled(options.env);
  } catch {
    return false;
  }
  const args = ['daemon', pipeName, BUILD_HASH];
  if (initJson) {
    args.push('--init-b64', Buffer.from(initJson, 'utf8').toString('base64'));
  }
  if (Number.isFinite(options.idleMs) && options.idleMs >= 1000) {
    args.push('--idle-ms', String(Math.round(options.idleMs)));
  }
  try {
    const child = spawn(exe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function emitDesktopHud(payload = {}, options = {}) {
  if (!isDesktopHudEnabled(options, options.env)) return false;
  const pipeName = options.pipeName || getDesktopHudPipeName(options.env);
  const wire = serializeWireEvent(payload, BUILD_HASH);
  const jsonLine = JSON.stringify(wire);

  return sendPipeLine(pipeName, jsonLine, () => {
    const spawned = spawnHudDaemon(pipeName, jsonLine, options);
    if (!spawned) {
      const retry = setTimeout(() => {
        sendPipeLine(pipeName, jsonLine, null);
      }, 180);
      if (retry && typeof retry.unref === 'function') retry.unref();
    }
  });
}

function emitDesktopRipple(x, y, options = {}) {
  if (![x, y].every(Number.isFinite)) return false;
  return emitDesktopHud(
    {
      ripple: {
        x,
        y,
        color: options.color || '#10B981',
        durationMs: options.durationMs ?? 650,
      },
      ...(options.rect ? { rect: options.rect } : {}),
      ...(options.text ? { text: options.text, meta: options.meta, tone: options.tone || 'info', durationMs: options.hudDurationMs ?? 2000 } : {}),
    },
    options,
  );
}

function hideDesktopHud(options = {}) {
  if (!isDesktopHudEnabled(options, options.env)) return false;
  const pipeName = options.pipeName || getDesktopHudPipeName(options.env);
  return sendPipeLine(pipeName, JSON.stringify({ cmd: 'hide', ver: BUILD_HASH }), null);
}

function stopDesktopHud(options = {}) {
  if (process.platform !== 'win32') return false;
  const pipeName = options.pipeName || getDesktopHudPipeName(options.env);
  return sendPipeLine(pipeName, JSON.stringify({ cmd: 'quit', ver: BUILD_HASH }), null);
}

function pingDesktopHud(options = {}) {
  if (process.platform !== 'win32') return Promise.resolve({ running: false });
  const pipeName = options.pipeName || getDesktopHudPipeName(options.env);
  const pipePath = `\\\\.\\pipe\\${pipeName}`;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(100, Math.min(3000, options.timeoutMs)) : 450;
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const sock = net.createConnection(pipePath);
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => {
      try {
        sock.write(`${JSON.stringify({ cmd: 'ping', ver: BUILD_HASH })}\n`, 'utf8');
      } catch {
        try { sock.destroy(); } catch {}
        finish({ running: false });
      }
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        try { sock.end(); } catch {}
        try {
          const parsed = JSON.parse(line);
          finish({ running: true, ...parsed });
        } catch {
          finish({ running: false });
        }
      }
    });
    sock.once('timeout', () => {
      try { sock.destroy(); } catch {}
      finish({ running: false });
    });
    sock.once('error', () => {
      try { sock.destroy(); } catch {}
      finish({ running: false });
    });
    sock.once('end', () => finish({ running: false }));
  });
}

function renderDesktopHudPreview(outPath, env = process.env) {
  const exe = ensureDesktopHudCompiled(env);
  const absOut = path.resolve(outPath);
  const out = execFileSync(exe, ['render-preview', absOut], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const lines = out.split(/\r?\n/);
  return JSON.parse(lines[lines.length - 1]);
}

module.exports = {
  HUD_VERSION,
  BUILD_HASH,
  getDesktopHudPipeName,
  isDesktopHudEnabled,
  serializeWireEvent,
  ensureDesktopHudCompiled,
  emitDesktopHud,
  emitDesktopRipple,
  hideDesktopHud,
  stopDesktopHud,
  pingDesktopHud,
  renderDesktopHudPreview,
};
