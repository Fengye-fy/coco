$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class InputFixture : Form {
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr handle, uint command);
    readonly Stopwatch press = new Stopwatch();
    readonly string log = Environment.GetEnvironmentVariable("COCO_INPUT_FIXTURE_LOG");
    public InputFixture(string name, int x, int y, int w, int h) {
        Text = name; StartPosition = FormStartPosition.Manual;
        FormBorderStyle = FormBorderStyle.None; Bounds = new Rectangle(x, y, w, h);
        MinimumSize = new Size(w, h); BackColor = Color.Beige; KeyPreview = true;
    }
    public static void Init() { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
    protected override void WndProc(ref Message m) {
        // Force the fallback capture path for the covered-window fixture.
        if (m.Msg == 0x317 && Text == "blank-print") { m.Result = new IntPtr(1); return; }
        // Reproduce an inactive app consuming its activation click.
        if (m.Msg == 0x21) { m.Result = new IntPtr(2); return; }
        base.WndProc(ref m);
    }
    protected override void OnPaint(PaintEventArgs e) {
        base.OnPaint(e);
        if (Environment.GetEnvironmentVariable("COCO_SMOKE_TARGET_ONLY") != "1") return;
        using (var font = new Font("Microsoft YaHei", 22)) {
            e.Graphics.DrawString("\u4fdd\u5b58\u6587\u4ef6  Test 823", font, Brushes.Black, 20, 65);
        }
    }
    protected override void OnMouseDown(MouseEventArgs e) { press.Restart(); base.OnMouseDown(e); }
    protected override void OnActivated(EventArgs e) {
        if (!String.IsNullOrEmpty(log)) File.AppendAllText(log, "activated|" + Text + "|" + DateTime.UtcNow.ToString("O") + "\n");
        base.OnActivated(e);
    }
    protected override void OnDeactivate(EventArgs e) {
        var fg = GetForegroundWindow();
        string reason = fg == IntPtr.Zero ? "none" : fg == GetWindow(Handle, 4) ? "owner" : "other";
        if (!String.IsNullOrEmpty(log)) File.AppendAllText(log, "deactivated|" + Text + "|" + reason + "|" + DateTime.UtcNow.ToString("O") + "\n");
        base.OnDeactivate(e);
    }
    protected override void OnMouseUp(MouseEventArgs e) {
        // Model a remote UI which needs a press to survive at least one frame.
        File.AppendAllText(log, "mouse|" + Text + "|" + e.X + "|" + e.Y + "|" + press.ElapsedMilliseconds + "\n");
        press.Reset(); base.OnMouseUp(e);
    }
    protected override void OnKeyPress(KeyPressEventArgs e) {
        File.AppendAllText(log, "key|" + Text + "|" + e.KeyChar + "\n"); base.OnKeyPress(e);
    }
}
'@
[InputFixture]::Init()
if ($env:COCO_TEST_OCCLUSION -eq '1') {
    $target = New-Object InputFixture('blank-print', 110, 90, 480, 320)
    $target.BackColor = [Drawing.Color]::Black
    $other = New-Object InputFixture('tiny-overlay', 130, 110, 34, 34)
    $target.TopMost = $true
    $target.Show()
    $other.TopMost = $true
    $other.Show()
    [Console]::Out.WriteLine($target.Handle.ToInt64().ToString())
    [Console]::Out.Flush()
    [System.Windows.Forms.Application]::Run($target)
    exit
}
if ($env:COCO_SMOKE_TARGET_ONLY -eq '1') {
    $target = New-Object InputFixture('input-target', 120, 160, 450, 400)
    # Keep only this disposable input target visible during the end-to-end check.
    $target.TopMost = $true
    $target.Show()
    [Console]::Out.WriteLine((@{ target = $target.Handle.ToInt64().ToString() } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
    [System.Windows.Forms.Application]::Run($target)
    exit
}
$owner = New-Object InputFixture('input-owner', 40, 80, 1100, 850)
$target = New-Object InputFixture('input-target', 120, 160, 900, 700)
$other = New-Object InputFixture('input-other', 1140, 160, 160, 160)
$owner.Show()
$target.Show()
$other.Show()
[Console]::Out.WriteLine((@{ owner = $owner.Handle.ToInt64().ToString(); target = $target.Handle.ToInt64().ToString(); other = $other.Handle.ToInt64().ToString() } | ConvertTo-Json -Compress))
[Console]::Out.Flush()
[System.Windows.Forms.Application]::Run($owner)
