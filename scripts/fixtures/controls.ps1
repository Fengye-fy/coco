$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Windows.Forms;

public class ControlsFixture : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    public ControlsFixture() {
        Text = "coco-ui-test";
        StartPosition = FormStartPosition.Manual;
        Bounds = new Rectangle(45, 45, 480, 385);
        var label = new Label { Text = "UIA ready", AutoSize = true, Location = new Point(22, 12) };
        var project = new TextBox { Name = "project", AccessibleName = "\u9879\u76ee", Text = "private-edit", Width = 170, Location = new Point(22, 45) };
        var department = new TextBox { Name = "dept", AccessibleName = "Team", Width = 170, Location = new Point(22, 75) };
        var password = new TextBox { UseSystemPasswordChar = true, Text = "secret-password", Name = "pass", AccessibleName = "Secret", Location = new Point(22, 105) };
        var consent = new CheckBox { AccessibleName = "preview", Text = "Preview", Location = new Point(22, 145) };
        var button = new Button { Text = "Check", AccessibleName = "Check", Location = new Point(22, 180) };
        var options = new ListBox { Location = new Point(22, 220), Size = new Size(160, 85) };
        options.Items.AddRange(new string[] { "Mercury", "Venus", "Earth" });
        button.Click += delegate {
            label.Text = project.Text == "\u9879\u76ee818" && department.Text == "QA" && consent.Checked && password.Text == "secret-password" ? "Verified 818" : "Mismatch";
        };
        Controls.AddRange(new Control[] { label, project, department, password, consent, button, options });
        Shown += delegate {
            Console.WriteLine(Handle.ToInt64());
            Console.Out.Flush();
        };
    }
}
'@
[System.Windows.Forms.Application]::Run((New-Object ControlsFixture))
