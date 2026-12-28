// deskdrop CornerDropZone — native WinForms drag-capture agent.
//
// Reveals semi-transparent drop zones at the screen corners ONLY while a
// drag operation is in progress (left mouse button held + cursor moved).
// Each zone is an OLE drop target: Windows delivers the dragged file list
// via IDataObject (CF_HDROP). On drop, paths are POSTed to the local
// deskdrop server which forwards them to the selected Tailscale peer.
//
// Compile (Windows, .NET Framework csc.exe):
//   csc.exe /target:winexe /reference:System.dll,System.Windows.Forms.dll,System.Drawing.dll /out:CornerDropZone.exe CornerDropZone.cs
//
// Usage:
//   CornerDropZone.exe [port] [peer] [inset] [zoneSize] [corners]
//     port     deskdrop server port          (default 47819)
//     peer     target peer hostname/IP       (default "" = first online peer)
//     inset    px inset from screen corner   (default 160)
//     zoneSize px size of each zone          (default 160)
//     corners  which corners: tl,tr,bl,br    (default "tl,tr,bl,br")

using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace Deskdrop
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                int port = args.Length > 0 ? int.Parse(args[0]) : 47819;
                string peer = args.Length > 1 ? args[1] : "";
                int inset = args.Length > 2 ? int.Parse(args[2]) : 160;
                int zoneSize = args.Length > 3 ? int.Parse(args[3]) : 160;
                string corners = args.Length > 4 ? args[4] : "tl,tr,bl,br";

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new CornerAgent(port, peer, inset, zoneSize, corners));
                return 0;
            }
            catch (Exception ex)
            {
                MessageBox.Show("deskdrop corner agent failed to start:\n" + ex.Message,
                    "deskdrop", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
    }

    /// <summary>
    /// Hidden orchestrator form. Polls mouse state to detect drag-in-progress
    /// and shows/hides the corner drop zones accordingly.
    /// </summary>
    internal class CornerAgent : Form
    {
        private readonly int _port;
        private readonly string _peer;
        private readonly int _inset;
        private readonly int _zoneSize;
        private readonly string _corners;

        private readonly List<DropZone> _zones = new List<DropZone>();
        private readonly Timer _pollTimer;

        // Mouse state tracking
        private bool _buttonWasDown = false;
        private Point _downPos = Point.Empty;
        private bool _dragActive = false;
        private int _hideCountdown = 0;

        // P/Invoke for cursor + button state
        [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT pt);
        [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);
        [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X; public int Y; }
        private const int VK_LBUTTON = 0x01;
        private const int VK_RBUTTON = 0x02;
        private const int VK_MBUTTON = 0x04;
        private const int DRAG_THRESHOLD = 8; // px of movement before we call it a drag

        public CornerAgent(int port, string peer, int inset, int zoneSize, string corners)
        {
            _port = port;
            _peer = peer;
            _inset = inset;
            _zoneSize = zoneSize;
            _corners = corners;

            // Hidden, no taskbar, no border
            this.FormBorderStyle = FormBorderStyle.None;
            this.ShowInTaskbar = false;
            this.StartPosition = FormStartPosition.Manual;
            this.Location = new Point(-32000, -32000);
            this.Size = new Size(1, 1);
            this.Opacity = 0;
            this.ShowInTaskbar = false;

            BuildZones();

            _pollTimer = new Timer();
            _pollTimer.Interval = 40; // ~25 Hz polling
            _pollTimer.Tick += OnPollTick;
            _pollTimer.Start();
        }

        private void BuildZones()
        {
            Rectangle vs = SystemInformation.VirtualScreen;
            string[] parts = _corners.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string c in parts)
            {
                string key = c.Trim().ToLowerInvariant();
                int x = 0, y = 0;
                if (key == "tl") { x = vs.Left + _inset; y = vs.Top + _inset; }
                else if (key == "tr") { x = vs.Right - _zoneSize - _inset; y = vs.Top + _inset; }
                else if (key == "bl") { x = vs.Left + _inset; y = vs.Bottom - _zoneSize - _inset; }
                else if (key == "br") { x = vs.Right - _zoneSize - _inset; y = vs.Bottom - _zoneSize - _inset; }
                else continue;

                var zone = new DropZone(x, y, _zoneSize, _zoneSize, _port, _peer);
                zone.Hide();
                _zones.Add(zone);
            }
        }

        private void OnPollTick(object sender, EventArgs e)
        {
            POINT pt;
            GetCursorPos(out pt);
            Point cur = new Point(pt.X, pt.Y);

            bool lDown = (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0;
            bool rDown = (GetAsyncKeyState(VK_RBUTTON) & 0x8000) != 0;
            bool mDown = (GetAsyncKeyState(VK_MBUTTON) & 0x8000) != 0;
            bool anyDown = lDown || rDown || mDown;

            if (anyDown && !_buttonWasDown)
            {
                // Button just went down — record position
                _downPos = cur;
                _dragActive = false;
                _hideCountdown = 0;
            }
            else if (anyDown && _buttonWasDown)
            {
                // Button still held — check if we've moved enough to be a drag
                if (!_dragActive)
                {
                    int dx = cur.X - _downPos.X;
                    int dy = cur.Y - _downPos.Y;
                    if (dx * dx + dy * dy > DRAG_THRESHOLD * DRAG_THRESHOLD)
                    {
                        _dragActive = true;
                        ShowZones();
                    }
                }
            }
            else if (!anyDown && _buttonWasDown)
            {
                // Button just released — drag ended (drop may have fired)
                _buttonWasDown = false;
                _dragActive = false;
                _hideCountdown = 20; // hide after ~800ms (20 * 40ms) to let drop register
            }

            if (_hideCountdown > 0)
            {
                _hideCountdown--;
                if (_hideCountdown == 0) HideZones();
            }

            _buttonWasDown = anyDown;
        }

        private void ShowZones()
        {
            foreach (var z in _zones) z.Show();
        }

        private void HideZones()
        {
            foreach (var z in _zones) z.Hide();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            _pollTimer.Stop();
            foreach (var z in _zones) { try { z.Close(); } catch { } }
            base.OnFormClosed(e);
        }
    }

    /// <summary>
    /// A single corner drop zone: small, topmost, semi-transparent,
    /// OLE drop target. Highlights on drag-over, sends files on drop.
    /// </summary>
    internal class DropZone : Form
    {
        private readonly int _port;
        private readonly string _peer;
        private bool _dragOver = false;

        public DropZone(int x, int y, int w, int h, int port, string peer)
        {
            _port = port;
            _peer = peer;

            this.FormBorderStyle = FormBorderStyle.None;
            this.StartPosition = FormStartPosition.Manual;
            this.Location = new Point(x, y);
            this.Size = new Size(w, h);
            this.TopMost = true;
            this.ShowInTaskbar = false;
            this.AllowDrop = true;
            this.Opacity = 0.18;
            this.BackColor = Color.FromArgb(34, 211, 238); // deskdrop cyan
            this.DoubleBuffered = true;

            // Make it look like a drop target
            this.Text = "";

            this.DragEnter += OnDragEnter;
            this.DragOver += OnDragOver;
            this.DragLeave += OnDragLeave;
            this.DragDrop += OnDragDrop;
        }

        private void OnDragEnter(object sender, DragEventArgs e)
        {
            if (HasFiles(e))
            {
                e.Effect = DragDropEffects.Copy;
                SetHighlight(true);
            }
            else
            {
                e.Effect = DragDropEffects.None;
            }
        }

        private void OnDragOver(object sender, DragEventArgs e)
        {
            if (HasFiles(e))
            {
                e.Effect = DragDropEffects.Copy;
                SetHighlight(true);
            }
            else
            {
                e.Effect = DragDropEffects.None;
                SetHighlight(false);
            }
        }

        private void OnDragLeave(object sender, EventArgs e)
        {
            SetHighlight(false);
        }

        private void OnDragDrop(object sender, DragEventArgs e)
        {
            SetHighlight(false);
            if (!HasFiles(e)) return;

            string[] files;
            try
            {
                files = (string[])e.Data.GetData(DataFormats.FileDrop);
            }
            catch { return; }
            if (files == null || files.Length == 0) return;

            // Send to deskdrop server in background
            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                try { SendToServer(files); }
                catch { /* best-effort */ }
            });
        }

        private static bool HasFiles(DragEventArgs e)
        {
            try { return e.Data.GetDataPresent(DataFormats.FileDrop); }
            catch { return false; }
        }

        private void SetHighlight(bool on)
        {
            if (_dragOver == on) return;
            _dragOver = on;
            this.Opacity = on ? 0.55 : 0.18;
            this.Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            // Draw a dashed border to indicate drop target
            using (var pen = new Pen(_dragOver ? Color.White : Color.FromArgb(180, 180, 180), 2))
            {
                pen.DashStyle = System.Drawing.Drawing2D.DashStyle.Dash;
                var rect = new Rectangle(2, 2, this.Width - 5, this.Height - 5);
                e.Graphics.DrawRectangle(pen, rect);
            }
            if (_dragOver)
            {
                using (var font = new Font("Segoe UI", 9f, FontStyle.Bold))
                using (var brush = new SolidBrush(Color.White))
                {
                    string label = "deskdrop";
                    var size = e.Graphics.MeasureString(label, font);
                    e.Graphics.DrawString(label, font, brush,
                        (this.Width - size.Width) / 2, (this.Height - size.Height) / 2);
                }
            }
        }

        private void SendToServer(string[] files)
        {
            string url = "http://127.0.0.1:" + _port + "/api/corner-drop";
            // Build JSON body manually (C# 5, no Newtonsoft)
            var sb = new StringBuilder();
            sb.Append("{\"paths\":[");
            for (int i = 0; i < files.Length; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append('\"').Append(JsonEscape(files[i])).Append('\"');
            }
            sb.Append("],\"peer\":\"").Append(JsonEscape(_peer)).Append("\"}");

            string json = sb.ToString();
            byte[] data = Encoding.UTF8.GetBytes(json);

            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "POST";
            req.ContentType = "application/json";
            req.ContentLength = data.Length;
            req.Timeout = 30000;
            using (var rs = req.GetRequestStream())
            {
                rs.Write(data, 0, data.Length);
            }
            using (var resp = (HttpWebResponse)req.GetResponse())
            {
                // Drain response
                using (var sr = new StreamReader(resp.GetResponseStream())) { sr.ReadToEnd(); }
            }
        }

        private static string JsonEscape(string s)
        {
            if (s == null) return "";
            var sb = new StringBuilder(s.Length + 8);
            foreach (char c in s)
            {
                switch (c)
                {
                    case '\\': sb.Append("\\\\"); break;
                    case '"': sb.Append("\\\""); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }
    }
}
