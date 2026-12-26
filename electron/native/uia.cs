// Loaded by the dedicated MTA helper only. Every request begins at the bound
// HWND, checks its owner and resolves a fresh element within that subtree.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text.RegularExpressions;
using System.Windows.Automation;

public class CocoControl {
    public string token;
    public string role;
    public string text;
    public string[] states;
}
public class CocoTree {
    public List<CocoControl> controls = new List<CocoControl>();
    public List<string> lines = new List<string>();
    public List<string[]> rows = new List<string[]>();
    public bool truncated;
}

public sealed class CocoUI {
    readonly int pid;
    readonly AutomationElement root;
    readonly TreeWalker walker = TreeWalker.ControlViewWalker;
    readonly CacheRequest cache = new CacheRequest();
    readonly Stopwatch elapsed = Stopwatch.StartNew();
    readonly CocoTree tree = new CocoTree();
    readonly string kind;
    readonly string query;
    int remaining = 450, skip, limit, chars;
    const string Changed = "UIA target changed. Read the tile again.";

    public CocoUI(long hwnd, int process, string mode, string filter, int offset, int count) {
        if (hwnd <= 0 || process <= 0) throw new Exception("Missing target HWND/PID.");
        pid = process;
        root = AutomationElement.FromHandle(new IntPtr(hwnd));
        if (root == null || root.Current.ProcessId != pid || root.Current.NativeWindowHandle != (int)hwnd)
            throw new Exception(Changed);
        kind = mode; query = filter; skip = offset; limit = count;
        cache.TreeScope = TreeScope.Element;
        foreach (var prop in new[] {
            AutomationElement.ProcessIdProperty, AutomationElement.IsOffscreenProperty,
            AutomationElement.IsPasswordProperty, AutomationElement.IsEnabledProperty,
            AutomationElement.ControlTypeProperty, AutomationElement.AutomationIdProperty,
            AutomationElement.HasKeyboardFocusProperty, AutomationElement.NameProperty
        }) cache.Add(prop);
    }
    bool Capped() {
        if (remaining > 0 && chars < 16000 && elapsed.ElapsedMilliseconds < 2600) return false;
        tree.truncated = true;
        return true;
    }
    static string Clean(string value, int max) {
        if (String.IsNullOrWhiteSpace(value)) return "";
        string s = Regex.Replace(value, @"\s+", " ").Trim();
        return s.Length <= max ? s : s.Substring(0, max);
    }
    static T Pattern<T>(AutomationElement el, AutomationPattern pattern) where T : class {
        object obj;
        return el.TryGetCurrentPattern(pattern, out obj) ? obj as T : null;
    }
    bool InScope(AutomationElement el) {
        for (int level = 0; el != null && level <= 18; level++) {
            if (el.Current.ProcessId != pid) return false;
            if (Automation.Compare(el, root)) return true;
            el = walker.GetParent(el);
        }
        return false;
    }
    // Editors may expose their value as their accessible name. Suppress it,
    // including password boxes, and never walk their text descendants.
    string Name(AutomationElement el) {
        var info = el.Cached;
        if (info.IsPassword) return "";
        string name = Clean(info.Name, 160);
        if (info.ControlType == ControlType.Edit || info.ControlType == ControlType.ComboBox || info.ControlType == ControlType.Document) {
            var value = Pattern<ValuePattern>(el, ValuePattern.Pattern);
            if (value != null) {
                string current = Clean(value.Current.Value, 160);
                if (current.Length > 0 && name.Contains(current)) name = "";
            }
            if (name.Length == 0 && info.ControlType == ControlType.Edit) {
                AutomationElement label = el.Current.LabeledBy;
                if (label != null && InScope(label) && label.Current.ControlType == ControlType.Text && !label.Current.IsPassword)
                    name = Clean(label.Current.Name, 160);
            }
        }
        return name;
    }
    static string Role(ControlType type) {
        if (type == ControlType.Edit) return "textbox";
        if (type == ControlType.Hyperlink) return "link";
        if (type == ControlType.RadioButton) return "radio";
        if (type == ControlType.TabItem) return "tab";
        return type.ProgrammaticName.Replace("ControlType.", "").ToLowerInvariant();
    }
    string Token(AutomationElement el, string name) {
        var info = el.Cached;
        return String.Join(".", el.GetRuntimeId()) + "|" + info.ControlType.Id + "|" + info.AutomationId + "|" + name;
    }
    void AddLine(string text) {
        if (text.Length == 0 || chars >= 16000) return;
        tree.lines.Add(text);
        chars += text.Length;
    }
    void AddRow(string[] cells) {
        string text = String.Join(" ", cells).Trim();
        if (text.Length == 0 || text.IndexOf(query, StringComparison.OrdinalIgnoreCase) == -1) return;
        if (skip > 0) { skip--; return; }
        if (tree.rows.Count >= limit) { tree.truncated = true; return; }
        chars += text.Length;
        tree.rows.Add(cells);
    }
    void ReadGrid(AutomationElement el) {
        var grid = Pattern<GridPattern>(el, GridPattern.Pattern);
        if (grid == null) return;
        int rows = grid.Current.RowCount, cols = Math.Min(24, grid.Current.ColumnCount);
        for (int i = 0; i < rows && !Capped() && !tree.truncated; i++) {
            var cells = new string[cols];
            for (int j = 0; j < cols && !Capped(); j++) {
                remaining--;
                var cell = grid.GetItem(i, j);
                if (cell == null || !InScope(cell) || cell.Current.IsPassword ||
                    cell.Current.ControlType == ControlType.Edit || cell.Current.IsOffscreen) continue;
                cells[j] = Clean(cell.Current.Name, 160);
            }
            AddRow(cells);
        }
    }
    void ReadDocument(AutomationElement el) {
        var text = Pattern<TextPattern>(el, TextPattern.Pattern);
        if (text == null) return;
        var range = text.DocumentRange;
        if (!true.Equals(range.GetAttributeValue(TextPattern.IsReadOnlyAttribute)) || range.GetChildren().Length != 0) return;
        AddLine(Clean(range.GetText(4000), 4000));
    }
    void Record(AutomationElement el, string name, string token) {
        var info = el.Cached;
        var type = info.ControlType;
        if (kind == "read_table") {
            if (type == ControlType.DataGrid || type == ControlType.Table) ReadGrid(el);
            return;
        }
        if (kind == "read_list") {
            if (type == ControlType.ListItem || type == ControlType.TreeItem) AddRow(new[] { name });
            return;
        }
        if (type == ControlType.Document) ReadDocument(el);
        if (type == ControlType.Text || type == ControlType.StatusBar || type == ControlType.HeaderItem ||
            type == ControlType.ToolTip || type == ControlType.ProgressBar) { AddLine(name); return; }

        bool group = type == ControlType.Pane || type == ControlType.Group || type == ControlType.List ||
            type == ControlType.DataGrid || type == ControlType.Table || type == ControlType.Document || type == ControlType.Custom;
        if (group && Pattern<ScrollPattern>(el, ScrollPattern.Pattern) == null &&
            Pattern<InvokePattern>(el, InvokePattern.Pattern) == null) {
            if (type != ControlType.Pane && type != ControlType.Document) AddLine(name);
            return;
        }
        var states = new List<string>();
        if (info.IsPassword) states.Add("protected");
        if (!info.IsEnabled) states.Add("disabled");
        if (info.HasKeyboardFocus) states.Add("focused");
        if (!info.IsPassword && type == ControlType.Edit) {
            var value = Pattern<ValuePattern>(el, ValuePattern.Pattern);
            if (value == null || value.Current.IsReadOnly) states.Add("readonly");
        }
        if (type == ControlType.CheckBox || type == ControlType.Button) {
            var toggle = Pattern<TogglePattern>(el, TogglePattern.Pattern);
            if (toggle != null) states.Add("checked=" + toggle.Current.ToggleState.ToString().ToLowerInvariant());
        }
        if (type == ControlType.ListItem || type == ControlType.RadioButton || type == ControlType.TabItem) {
            var selection = Pattern<SelectionItemPattern>(el, SelectionItemPattern.Pattern);
            if (selection != null && selection.Current.IsSelected) states.Add("selected");
        }
        if (type == ControlType.ComboBox || type == ControlType.TreeItem) {
            var expand = Pattern<ExpandCollapsePattern>(el, ExpandCollapsePattern.Pattern);
            if (expand != null) states.Add(expand.Current.ExpandCollapseState.ToString().ToLowerInvariant());
        }
        tree.controls.Add(new CocoControl { token = token, role = Role(type), text = name, states = states.ToArray() });
        chars += name.Length;
    }
    AutomationElement Walk(AutomationElement parent, string target, int depth) {
        if (depth > 16 || Capped()) return null;
        for (var el = walker.GetFirstChild(parent, cache); el != null && !Capped(); el = walker.GetNextSibling(el, cache)) {
            remaining--;
            var info = el.Cached;
            var type = info.ControlType;
            if (info.ProcessId != pid || info.IsOffscreen || type == ControlType.TitleBar ||
                type == ControlType.Separator || type == ControlType.Thumb || type == ControlType.Image) continue;
            string name = Name(el), token = Token(el, name);
            if (target == null) Record(el, name, token);
            else if (token == target && !info.IsPassword && info.IsEnabled && InScope(el)) return el;
            if (info.IsPassword || type == ControlType.Edit || (kind == "read_table" && tree.truncated)) continue;
            var match = Walk(el, target, depth + 1);
            if (match != null) return match;
        }
        return null;
    }
    public CocoTree Read() {
        Walk(root, null, 0);
        return tree;
    }
    public bool Control(string token, string op, string method, string text, int amount) {
        if (String.IsNullOrEmpty(token)) throw new Exception(Changed);
        var el = Walk(root, token, 0);
        if (el == null || el.Current.IsPassword || !el.Current.IsEnabled || el.Current.IsOffscreen)
            throw new Exception(Changed);
        if (method == "fill" && el.Current.ControlType == ControlType.Edit) {
            var value = Pattern<ValuePattern>(el, ValuePattern.Pattern);
            if (value == null || value.Current.IsReadOnly) throw new Exception("No writable UIA ValuePattern.");
            if (op == "validate") return true;
            if (op == "set") { value.SetValue(text); return true; }
            if (op == "verify") return String.Equals(value.Current.Value, text, StringComparison.Ordinal);
        }
        if (op != "perform") throw new Exception("Unsupported UIA field. Read controls again.");
        if (method == "click") {
            var invoke = Pattern<InvokePattern>(el, InvokePattern.Pattern);
            if (invoke != null) { invoke.Invoke(); return true; }
        }
        if (method == "click" || method == "select") {
            var select = Pattern<SelectionItemPattern>(el, SelectionItemPattern.Pattern);
            if (select != null) { select.Select(); return true; }
        }
        if (method == "toggle") {
            var toggle = Pattern<TogglePattern>(el, TogglePattern.Pattern);
            if (toggle != null) { toggle.Toggle(); return true; }
        }
        if (method == "expand" || method == "collapse") {
            var expand = Pattern<ExpandCollapsePattern>(el, ExpandCollapsePattern.Pattern);
            if (expand != null) {
                if (method == "expand") expand.Expand(); else expand.Collapse();
                return true;
            }
        }
        if (method == "scroll" && amount != 0 && Math.Abs(amount) <= 10) {
            var scroll = Pattern<ScrollPattern>(el, ScrollPattern.Pattern);
            if (scroll != null && scroll.Current.VerticallyScrollable) {
                for (int i = 0; i < Math.Abs(amount); i++)
                    scroll.Scroll(ScrollAmount.NoAmount, amount > 0 ? ScrollAmount.SmallIncrement : ScrollAmount.SmallDecrement);
                return true;
            }
        }
        throw new Exception("Control does not support this UIA pattern.");
    }
}
